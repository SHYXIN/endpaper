import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook, mergeSnapshots, type SyncSnapshotData } from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-connection-tokens-'));
  file = path.join(dir, 'Notebook.sqlite');
  nb = Notebook.open(file);
});

afterEach(() => {
  try {
    nb.close();
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true });
});

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function fileBytes(notebookFile: string): string {
  return ['', '-wal', '-shm']
    .map((suffix) => `${notebookFile}${suffix}`)
    .filter((candidate) => existsSync(candidate))
    .map((candidate) => readFileSync(candidate).toString('latin1'))
    .join('\n');
}

function storedHash(notebook: Notebook, name: string): string | null {
  const raw = new DatabaseSync(notebook.filePath);
  try {
    const row = raw.prepare('SELECT token_hash FROM connections WHERE name = ?').get(name) as
      | { token_hash: string | null }
      | undefined;
    return row?.token_hash ?? null;
  } finally {
    raw.close();
  }
}

describe('connection tokens', () => {
  it('generates a plaintext once and stores only a SHA-256 hash in SQLite', () => {
    nb.createConnection('claude', 'approval');
    const revision = nb.getRevision();
    const result = nb.setConnectionToken('claude');
    const token = result.token;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.connection).toMatchObject({ name: 'claude', policy: 'approval', hasToken: true });
    expect(result.connection).not.toHaveProperty('token');
    expect(result.connection).not.toHaveProperty('tokenHash');
    expect(result.connection).not.toHaveProperty('token_hash');
    const hash = sha256(token);
    expect(storedHash(nb, 'claude')).toBe(hash);
    expect(storedHash(nb, 'claude')).not.toBe(token);
    expect(fileBytes(file)).not.toContain(token);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listOps(500)).toHaveLength(0);
    expect(nb.verifyConnectionToken('claude', token)).toBe(true);

    const connection = nb.getConnection('claude')!;
    expect(connection.hasToken).toBe(true);
    expect(Object.keys(connection).sort()).toEqual(['createdAt', 'hasToken', 'name', 'policy']);
    const listed = nb.listConnections();
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(JSON.stringify(listed)).not.toContain(hash);
    const state = nb.getState();
    expect(JSON.stringify(state)).not.toContain(token);
    expect(JSON.stringify(state)).not.toContain(hash);
    expect(state.connections.find((entry) => entry.name === 'claude')?.hasToken).toBe(true);

    const sync = nb.exportSyncSnapshot('token-notebook');
    expect(sync.connections).toEqual([
      { name: 'claude', policy: 'approval', createdAt: connection.createdAt },
    ]);
    expect(sync.connections[0]).not.toHaveProperty('hasToken');
    expect(JSON.stringify(sync)).not.toContain(token);
    expect(JSON.stringify(sync)).not.toContain(hash);
    const exported = JSON.parse(nb.exportJSON());
    expect(exported.connections).toEqual([
      { name: 'claude', policy: 'approval', createdAt: connection.createdAt },
    ]);
    const jsonText = nb.exportJSON();
    expect(jsonText).not.toContain(token);
    expect(jsonText).not.toContain(hash);
    expect(nb.exportMarkdown()).not.toContain(token);
    expect(nb.exportMarkdown()).not.toContain(hash);
  });

  it('verifies only the matching connection token and unauthenticated lookups stay false', () => {
    nb.createConnection('claude');
    nb.createConnection('codex');
    const tokenA = 'claude-token-0123456789abcdef';
    const tokenB = 'codex-token-0123456789abcdef';
    const a = nb.setConnectionToken('claude', tokenA);
    const b = nb.setConnectionToken('codex', tokenB);
    expect(a.token).toBe(tokenA);
    expect(b.token).toBe(tokenB);
    expect(sha256(tokenA)).not.toBe(sha256(tokenB));
    expect(storedHash(nb, 'claude')).toBe(sha256(tokenA));
    expect(storedHash(nb, 'codex')).toBe(sha256(tokenB));

    expect(nb.verifyConnectionToken('claude', tokenA)).toBe(true);
    expect(nb.verifyConnectionToken('codex', tokenB)).toBe(true);
    expect(nb.verifyConnectionToken('claude', tokenB)).toBe(false);
    expect(nb.verifyConnectionToken('codex', tokenA)).toBe(false);
    expect(nb.verifyConnectionToken('claude', '')).toBe(false);
    expect(nb.verifyConnectionToken('claude', 'wrong-token-0123456789abcdef')).toBe(false);
    expect(nb.verifyConnectionToken('claude', tokenA.slice(0, -1))).toBe(false);
    expect(nb.verifyConnectionToken('ghost', tokenA)).toBe(false);
    expect(nb.authenticateConnectionToken(tokenA)).toBe('claude');
    expect(nb.authenticateConnectionToken(tokenB)).toBe('codex');
    expect(nb.authenticateConnectionToken('')).toBeNull();
    expect(nb.authenticateConnectionToken('wrong-token-0123456789abcdef')).toBeNull();
  });

  it('rejects short, whitespace, non-string and duplicate explicit tokens without writes', () => {
    nb.createConnection('claude');
    nb.createConnection('codex');
    const revision = nb.getRevision();
    expect(() => nb.setConnectionToken('claude', 'short')).toThrow(/16 to 512 visible characters/);
    expect(() => nb.setConnectionToken('claude', 'has whitespace 0123456789')).toThrow(/16 to 512 visible characters/);
    expect(() => nb.setConnectionToken('claude', 42 as unknown as string)).toThrow(/16 to 512 visible characters/);
    expect(nb.getConnection('claude')?.hasToken).toBe(false);
    const other = 'codex-token-0123456789abcdef';
    nb.setConnectionToken('codex', other);
    expect(() => nb.setConnectionToken('claude', other)).toThrow(/already assigned to another connection/);
    expect(nb.getConnection('claude')?.hasToken).toBe(false);
    expect(nb.verifyConnectionToken('claude', other)).toBe(false);
    expect(nb.verifyConnectionToken('codex', other)).toBe(true);
    expect(() => nb.setConnectionToken('ghost', 'ghost-token-0123456789abcdef')).toThrow(/not registered/);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listOps(500)).toHaveLength(0);
  });

  it('rotates and revokes immediately, policy changes preserve the token, and deleting removes it', () => {
    nb.createConnection('claude', 'approval');
    const revision = nb.getRevision();
    const first = nb.setConnectionToken('claude');
    const firstHash = storedHash(nb, 'claude');
    const second = nb.setConnectionToken('claude');
    expect(second.token).not.toBe(first.token);
    expect(storedHash(nb, 'claude')).toBe(sha256(second.token));
    expect(storedHash(nb, 'claude')).not.toBe(firstHash);
    expect(nb.verifyConnectionToken('claude', first.token)).toBe(false);
    expect(nb.authenticateConnectionToken(first.token)).toBeNull();
    expect(nb.verifyConnectionToken('claude', second.token)).toBe(true);
    expect(nb.setConnectionPolicy('claude', 'direct')).toMatchObject({ policy: 'direct', hasToken: true });
    expect(nb.verifyConnectionToken('claude', second.token)).toBe(true);
    expect(nb.setConnectionPolicy('claude', 'approval')).toMatchObject({ policy: 'approval', hasToken: true });
    expect(nb.verifyConnectionToken('claude', second.token)).toBe(true);

    const cleared = nb.clearConnectionToken('claude');
    expect(cleared.hasToken).toBe(false);
    expect(storedHash(nb, 'claude')).toBeNull();
    expect(nb.verifyConnectionToken('claude', second.token)).toBe(false);
    expect(nb.authenticateConnectionToken(second.token)).toBeNull();

    const third = nb.setConnectionToken('claude');
    expect(nb.verifyConnectionToken('claude', third.token)).toBe(true);
    nb.deleteConnection('claude');
    expect(nb.getConnection('claude')).toBeNull();
    expect(nb.verifyConnectionToken('claude', third.token)).toBe(false);
    expect(nb.authenticateConnectionToken(third.token)).toBeNull();
    expect(storedHash(nb, 'claude')).toBeNull();
    const recreated = nb.createConnection('claude');
    expect(recreated.hasToken).toBe(false);
    expect(nb.verifyConnectionToken('claude', third.token)).toBe(false);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listOps(500)).toHaveLength(0);
  });

  it('keeps tokens out of snapshots and merges, and preserves local hashes by connection name on import', () => {
    nb.createConnection('claude');
    nb.createConnection('codex');
    const tokenA = nb.setConnectionToken('claude').token;
    const tokenB = nb.setConnectionToken('codex').token;
    const hashA = storedHash(nb, 'claude');
    const hashB = storedHash(nb, 'codex');
    const snapshot = nb.exportSyncSnapshot('token-notebook');
    expect(JSON.stringify(snapshot)).not.toContain(tokenA);
    expect(JSON.stringify(snapshot)).not.toContain(tokenB);
    expect(JSON.stringify(snapshot)).not.toContain(hashA!);
    expect(JSON.stringify(snapshot)).not.toContain(hashB!);
    expect(snapshot.connections.every((connection) => !('hasToken' in connection))).toBe(true);
    const merged = mergeSnapshots(snapshot, snapshot, snapshot);
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(JSON.stringify(merged.snapshot)).not.toContain(tokenA);
      expect(JSON.stringify(merged.snapshot)).not.toContain(hashA!);
    }

    const copyFile = path.join(dir, 'Copy.sqlite');
    const copy = Notebook.open(copyFile);
    try {
      copy.importSyncSnapshot(snapshot, 'token-notebook');
      expect(copy.getConnection('claude')).toMatchObject({ hasToken: false });
      expect(copy.verifyConnectionToken('claude', tokenA)).toBe(false);
      expect(storedHash(copy, 'claude')).toBeNull();
      expect(fileBytes(copyFile)).not.toContain(tokenA);
      // A second device generates its own token. That token never travels out.
      const copyToken = copy.setConnectionToken('claude').token;
      expect(copyToken).not.toBe(tokenA);
      expect(copy.verifyConnectionToken('claude', tokenA)).toBe(false);
      expect(copy.verifyConnectionToken('claude', copyToken)).toBe(true);
      const copySnapshot = copy.exportSyncSnapshot('token-notebook');
      expect(JSON.stringify(copySnapshot)).not.toContain(copyToken);
      expect(JSON.stringify(copySnapshot)).not.toContain(sha256(copyToken));
      const copyHashBefore = storedHash(copy, 'claude');

      // Incoming extra token-shaped fields are ignored; the local hash stays.
      const incoming = JSON.parse(JSON.stringify(copySnapshot)) as SyncSnapshotData & {
        connections: Array<Record<string, unknown>>;
      };
      for (const connection of incoming.connections) {
        connection.token_hash = sha256('attacker-supplied-token');
        connection.tokenHash = sha256('another-attacker-token');
        connection.token = 'attacker-supplied-token';
        connection.hasToken = true;
      }
      nb.importSyncSnapshot(incoming, 'token-notebook');
      expect(storedHash(nb, 'claude')).toBe(hashA);
      expect(storedHash(nb, 'codex')).toBe(hashB);
      expect(nb.verifyConnectionToken('claude', tokenA)).toBe(true);
      expect(nb.verifyConnectionToken('codex', tokenB)).toBe(true);
      expect(nb.verifyConnectionToken('claude', copyToken)).toBe(false);
      expect(storedHash(nb, 'claude')).not.toBe(sha256('attacker-supplied-token'));
      expect(nb.getConnection('claude')?.hasToken).toBe(true);
      expect(copy.verifyConnectionToken('claude', tokenA)).toBe(false);
      expect(storedHash(copy, 'claude')).toBe(copyHashBefore);

      // A connection missing from the incoming snapshot is still removed, with its local token.
      const withoutCodex = JSON.parse(JSON.stringify(copySnapshot)) as SyncSnapshotData;
      withoutCodex.connections = withoutCodex.connections.filter((connection) => connection.name !== 'codex');
      nb.importSyncSnapshot(withoutCodex, 'token-notebook');
      expect(nb.getConnection('claude')?.hasToken).toBe(true);
      expect(nb.verifyConnectionToken('claude', tokenA)).toBe(true);
      expect(nb.getConnection('codex')).toBeNull();
      expect(nb.verifyConnectionToken('codex', tokenB)).toBe(false);
      expect(nb.authenticateConnectionToken(tokenB)).toBeNull();
      expect(storedHash(nb, 'codex')).toBeNull();
    } finally {
      copy.close();
    }
  });

  it('keeps the token local through named versions, restore and undo', () => {
    nb.createConnection('claude');
    const token = nb.setConnectionToken('claude').token;
    const hash = storedHash(nb, 'claude');
    const version = nb.saveVersion('before edits');
    const stateWithVersions = JSON.stringify(nb.getSyncStateValues());
    expect(stateWithVersions).not.toContain(token);
    expect(stateWithVersions).not.toContain(hash!);
    const savedVersion = JSON.parse(nb.getSyncStateValues().versions!) as Array<{
      snapshot: { connections: Array<Record<string, unknown>> };
    }>;
    expect(savedVersion[0].snapshot.connections).toEqual([
      expect.objectContaining({ name: 'claude', policy: 'approval' }),
    ]);
    expect(savedVersion[0].snapshot.connections[0]).not.toHaveProperty('hasToken');

    nb.updateEntityFields('book-hobbit', { rating: 2 });
    const restored = nb.restoreVersion(version.id);
    expect(restored.op.action).toBe('restore_version');
    expect(nb.getConnection('claude')?.hasToken).toBe(true);
    expect(storedHash(nb, 'claude')).toBe(hash);
    expect(nb.verifyConnectionToken('claude', token)).toBe(true);
    expect(nb.authenticateConnectionToken(token)).toBe('claude');
    nb.undoOp(restored.op.id);
    expect(nb.verifyConnectionToken('claude', token)).toBe(true);
    expect(storedHash(nb, 'claude')).toBe(hash);
    expect(nb.getConnection('claude')?.hasToken).toBe(true);
  });
});

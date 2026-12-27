import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import type { Notebook } from './notebook.js';
import type {
  MergeConflictChoice,
  PruneRevisionsResult,
  SyncConfigInput,
  SyncConfigView,
  SyncResult,
  SyncSnapshotData,
} from './types.js';
import { mergeSnapshots } from './sync-merge.js';

const NOTEBOOK_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const MAX_PRUNE_KEEP = 1000;

export interface SyncNowOptions {
  force?: 'push' | 'pull';
  /** Chosen side per unresolved conflict id from a previous conflict result. */
  resolutions?: Record<string, MergeConflictChoice>;
}

export interface SyncEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

export function deriveSyncKey(passphrase: string, notebookId: string): string {
  return scryptSync(passphrase, `endpaper-sync:${notebookId}`, 32, SCRYPT_OPTIONS).toString('base64');
}

export function snapshotHash(snapshot: SyncSnapshotData): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function isEnvelope(value: unknown): value is SyncEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    record.alg === 'aes-256-gcm' &&
    typeof record.iv === 'string' &&
    record.iv.length > 0 &&
    typeof record.tag === 'string' &&
    record.tag.length > 0 &&
    typeof record.data === 'string' &&
    record.data.length > 0
  );
}

export function encryptSnapshot(snapshot: SyncSnapshotData, keyB64: string, notebookId: string): SyncEnvelope {
  const key = Buffer.from(keyB64, 'base64');
  const plain = deflateSync(Buffer.from(JSON.stringify(snapshot), 'utf8'));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(notebookId, 'utf8'));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64'), data: data.toString('base64') };
}

export function decryptSnapshot(envelope: unknown, keyB64: string, notebookId: string): SyncSnapshotData {
  if (!isEnvelope(envelope)) throw new Error('Sync server returned an invalid encrypted snapshot.');
  try {
    const key = Buffer.from(keyB64, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAAD(Buffer.from(notebookId, 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
    const snapshot = JSON.parse(inflateSync(plain).toString('utf8')) as SyncSnapshotData;
    if (!snapshot || snapshot.format !== 'endpaper-sync-snapshot' || snapshot.version !== 1 || snapshot.notebookId !== notebookId) {
      throw new Error('bad snapshot');
    }
    return snapshot;
  } catch {
    throw new Error('Could not decrypt the remote snapshot. Check the passphrase and notebook id.');
  }
}

function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('Server URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Server URL must start with http:// or https://');
  if (url.search || url.hash) throw new Error('Server URL must not include a query or fragment.');
  return url.toString().replace(/\/+$/, '');
}

function isConfigured(state: Record<string, string>): boolean {
  return Boolean(state.serverUrl && state.notebookId && state.key);
}

export function getSyncConfigView(notebook: Notebook): SyncConfigView {
  const state = notebook.getSyncStateValues();
  if (!isConfigured(state)) return { configured: false, deviceId: state.deviceId };
  return {
    configured: true,
    serverUrl: state.serverUrl,
    notebookId: state.notebookId,
    deviceId: state.deviceId,
    hasToken: Boolean(state.token),
    autoSync: state.autoSync !== '0',
    baseRemoteRevision: Number(state.baseRemoteRevision || 0),
    lastSyncedAt: state.lastSyncedAt || null,
  };
}

export function setSyncAutoSync(notebook: Notebook, enabled: boolean): SyncConfigView {
  notebook.setSyncStateValues({ autoSync: enabled ? '1' : '0' });
  return getSyncConfigView(notebook);
}

export function configureSync(notebook: Notebook, input: SyncConfigInput): SyncConfigView {
  const serverUrl = normalizeServerUrl(input.serverUrl);
  const notebookId = String(input.notebookId ?? '').trim();
  if (!NOTEBOOK_ID.test(notebookId)) {
    throw new Error('Notebook id must start with a letter or digit and use letters, digits, hyphens, or underscores (max 64).');
  }
  const passphrase = String(input.passphrase ?? '');
  if (passphrase.length < 8) throw new Error('Passphrase must be at least 8 characters.');
  const existing = notebook.getSyncStateValues();
  const deviceId = existing.deviceId || randomUUID();
  notebook.setSyncStateValues({
    serverUrl,
    notebookId,
    token: input.token?.trim() || null,
    key: deriveSyncKey(passphrase, notebookId),
    deviceId,
    autoSync: existing.autoSync ?? '1',
    baseRemoteRevision: '0',
    baseLocalHash: '',
    baseSnapshot: null,
    lastSyncedAt: null,
  });
  return getSyncConfigView(notebook);
}

export function disableSync(notebook: Notebook): SyncConfigView {
  notebook.setSyncStateValues({
    serverUrl: null,
    notebookId: null,
    token: null,
    key: null,
    autoSync: null,
    baseRemoteRevision: null,
    baseLocalHash: null,
    baseSnapshot: null,
    lastSyncedAt: null,
  });
  return getSyncConfigView(notebook);
}

async function requestJson(
  url: string,
  init: RequestInit,
  token?: string,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new Error(`Sync server request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  if (text) {
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = null;
    }
  }
  return { status: response.status, body };
}

function httpError(status: number, body: Record<string, unknown> | null): Error {
  if (status === 401) return new Error('Sync server rejected the token (HTTP 401).');
  const message =
    body && typeof body.message === 'string' ? body.message : body && typeof body.error === 'string' ? body.error : `HTTP ${status}`;
  return new Error(`Sync server error: ${message}`);
}

async function pullLatest(
  notebook: Notebook,
  baseUrl: string,
  notebookId: string,
  token: string | undefined,
  key: string,
): Promise<{ revision: number; hash: string; snapshot: SyncSnapshotData }> {
  const response = await requestJson(`${baseUrl}/v1/notebooks/${encodeURIComponent(notebookId)}/latest`, { method: 'GET' }, token);
  if (response.status === 404) throw new Error('The sync server has no snapshot for this notebook yet.');
  if (response.status !== 200) throw httpError(response.status, response.body);
  const revision = Number(response.body?.revision);
  if (!Number.isFinite(revision) || revision < 1) throw new Error('Sync server returned an invalid revision.');
  const snapshot = decryptSnapshot(response.body?.envelope, key, notebookId);
  notebook.importSyncSnapshot(snapshot, notebookId);
  return { revision, hash: snapshotHash(notebook.exportSyncSnapshot(notebookId)), snapshot };
}

async function loadSnapshotAt(
  baseUrl: string,
  notebookId: string,
  revision: number,
  token: string | undefined,
  key: string,
): Promise<SyncSnapshotData> {
  const response = await requestJson(
    `${baseUrl}/v1/notebooks/${encodeURIComponent(notebookId)}/revisions/${revision}`,
    { method: 'GET' },
    token,
  );
  if (response.status !== 200) throw httpError(response.status, response.body);
  return decryptSnapshot(response.body?.envelope, key, notebookId);
}

async function pushSnapshot(
  baseUrl: string,
  notebookId: string,
  deviceId: string,
  token: string | undefined,
  key: string,
  localSnapshot: SyncSnapshotData,
  baseRevision: number,
  force: boolean,
): Promise<{ revision: number }> {
  const envelope = encryptSnapshot(localSnapshot, key, notebookId);
  const response = await requestJson(
    `${baseUrl}/v1/notebooks/${encodeURIComponent(notebookId)}`,
    { method: 'PUT', body: JSON.stringify({ baseRevision, deviceId, envelope, force }) },
    token,
  );
  if (response.status === 409) throw new Error('Remote revision changed while pushing. Run Sync now again.');
  if (response.status !== 200 && response.status !== 201) throw httpError(response.status, response.body);
  const revision = Number(response.body?.revision);
  if (!Number.isFinite(revision)) throw new Error('Sync server returned an invalid revision.');
  return { revision };
}

export async function syncNow(notebook: Notebook, options: SyncNowOptions = {}): Promise<SyncResult> {
  const state = notebook.getSyncStateValues();
  if (!isConfigured(state)) throw new Error('Sync is not configured. Set the server URL, notebook id, and passphrase first.');
  const { serverUrl, notebookId, key } = state;
  const deviceId = state.deviceId || randomUUID();
  const token = state.token || undefined;
  const baseUrl = serverUrl.replace(/\/+$/, '');
  const localSnapshot = notebook.exportSyncSnapshot(notebookId);
  const localHash = snapshotHash(localSnapshot);
  const localRevision = notebook.getRevision();
  const baseLocalHash = state.baseLocalHash || '';
  const baseRemoteRevision = Number(state.baseRemoteRevision || 0);
  const localDirty = localHash !== baseLocalHash;

  const meta = await requestJson(`${baseUrl}/v1/notebooks/${encodeURIComponent(notebookId)}`, { method: 'GET' }, token);
  if (meta.status !== 200) throw httpError(meta.status, meta.body);
  const remoteRevision = Number(meta.body?.revision ?? 0);
  const remoteDirty = remoteRevision !== baseRemoteRevision;

  const saveBase = (remoteRev: number, hash: string) =>
    notebook.setSyncStateValues({
      baseRemoteRevision: String(remoteRev),
      baseLocalHash: hash,
      lastSyncedAt: new Date().toISOString(),
    });

  const doPull = async (): Promise<SyncResult> => {
    const pulled = await pullLatest(notebook, baseUrl, notebookId, token, key);
    notebook.setSyncStateValues({ baseSnapshot: JSON.stringify(pulled.snapshot) });
    saveBase(pulled.revision, pulled.hash);
    return {
      action: 'pulled',
      remoteRevision: pulled.revision,
      localRevision: notebook.getRevision(),
      message: `Pulled revision ${pulled.revision} from the server.`,
    };
  };
  const doPush = async (
    expectedBase: number,
    force: boolean,
    snapshotToPush: SyncSnapshotData = localSnapshot,
    hashToSave: string = localHash,
  ): Promise<SyncResult> => {
    const pushed = await pushSnapshot(baseUrl, notebookId, deviceId, token, key, snapshotToPush, expectedBase, force);
    notebook.setSyncStateValues({ baseSnapshot: JSON.stringify(snapshotToPush) });
    saveBase(pushed.revision, hashToSave);
    return {
      action: 'pushed',
      remoteRevision: pushed.revision,
      localRevision,
      message: `Pushed local notebook as revision ${pushed.revision}.`,
    };
  };

  if (options.force === 'pull') return doPull();
  if (options.force === 'push') return doPush(remoteRevision, true);
  if (remoteRevision === 0) return doPush(0, false);
  if (!localDirty && !remoteDirty) {
    return { action: 'up_to_date', remoteRevision, localRevision, message: 'Already up to date.' };
  }
  if (!localDirty && remoteDirty) return doPull();
  if (localDirty && !remoteDirty) return doPush(remoteRevision, false);
  let baseUnavailable = false;
  // Both sides changed. Try a three-way merge against the last synced snapshot.
  if (baseRemoteRevision > 0) {
    let baseSnapshot: SyncSnapshotData | null = null;
    if (state.baseSnapshot) {
      try {
        baseSnapshot = JSON.parse(state.baseSnapshot) as SyncSnapshotData;
      } catch {
        baseSnapshot = null;
      }
    }
    if (!baseSnapshot) {
      try {
        baseSnapshot = await loadSnapshotAt(baseUrl, notebookId, baseRemoteRevision, token, key);
      } catch {
        baseSnapshot = null;
        baseUnavailable = true;
      }
    }
    const latestResponse = await requestJson(
      `${baseUrl}/v1/notebooks/${encodeURIComponent(notebookId)}/latest`,
      { method: 'GET' },
      token,
    );
    if (latestResponse.status !== 200) throw httpError(latestResponse.status, latestResponse.body);
    const latestRevision = Number(latestResponse.body?.revision);
    const remoteSnapshot = decryptSnapshot(latestResponse.body?.envelope, key, notebookId);
    if (baseSnapshot) {
      const merge = mergeSnapshots(baseSnapshot, localSnapshot, remoteSnapshot, { resolutions: options.resolutions });
      if (merge.ok) {
        const mergedRevision = await pushSnapshot(
          baseUrl,
          notebookId,
          deviceId,
          token,
          key,
          merge.snapshot,
          latestRevision,
          false,
        );
        notebook.importSyncSnapshot(merge.snapshot, notebookId);
        const mergedHash = snapshotHash(notebook.exportSyncSnapshot(notebookId));
        notebook.setSyncStateValues({ baseSnapshot: JSON.stringify(merge.snapshot) });
        saveBase(mergedRevision.revision, mergedHash);
        return {
          action: 'pushed',
          remoteRevision: mergedRevision.revision,
          localRevision: notebook.getRevision(),
          message: `Merged local and remote changes and pushed revision ${mergedRevision.revision}.`,
          merged: true,
        };
      }
      return {
        action: 'conflict',
        remoteRevision,
        localRevision,
        message: `Conflict: ${merge.conflicts.slice(0, 3).join('; ')}. Choose a side for each conflict, or Push local or Pull remote.`,
        conflict: { localRevision, remoteRevision, summary: merge.conflicts.join('; '), details: merge.details },
      };
    }
  }
  // No usable common base (a new device, or the old revision was pruned).
  // The only truthful guidance is a whole-notebook choice.
  const missingBaseDetail = {
    id: 'missing-base',
    kind: 'other' as const,
    summary: baseUnavailable
      ? `The last synced base snapshot (revision ${baseRemoteRevision}) is no longer on the server, so fields cannot be merged safely. Choosing local keeps all local content; choosing remote replaces local with the whole remote notebook.`
      : 'This device has no common base snapshot with the server yet, so fields cannot be merged safely. Choosing local keeps all local content; choosing remote replaces local with the whole remote notebook.',
    label: 'Whole notebook',
    localValue: `Local notebook (revision ${localRevision})`,
    remoteValue: `Remote revision ${remoteRevision}`,
    choices: ['local' as const, 'remote' as const],
  };
  const missingBaseChoice = options.resolutions?.[missingBaseDetail.id];
  if (missingBaseChoice === 'local') return doPush(remoteRevision, true);
  if (missingBaseChoice === 'remote') return doPull();
  return {
    action: 'conflict',
    remoteRevision,
    localRevision,
    message: `Conflict: local edits and remote revision ${remoteRevision} both exist. Choose Push local or Pull remote.`,
    conflict: {
      localRevision,
      remoteRevision,
      summary: 'local edits and remote revision both exist',
      details: [missingBaseDetail],
    },
  };
}

/**
 * Ask the sync server to delete old snapshot revisions. `keep` is the number
 * of newest revisions to retain, including the latest. This only touches
 * server snapshots, never the local notebook or its local change log.
 */
export async function pruneRemoteRevisions(notebook: Notebook, keep: number): Promise<PruneRevisionsResult> {
  if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 1 || keep > MAX_PRUNE_KEEP) {
    throw new Error(`keep must be an integer from 1 to ${MAX_PRUNE_KEEP}.`);
  }
  const state = notebook.getSyncStateValues();
  if (!isConfigured(state)) throw new Error('Sync is not configured. Set the server URL, notebook id, and passphrase first.');
  const { serverUrl, notebookId } = state;
  const token = state.token || undefined;
  const baseUrl = serverUrl.replace(/\/+$/, '');
  const response = await requestJson(
    `${baseUrl}/v1/notebooks/${encodeURIComponent(notebookId)}/prune`,
    { method: 'POST', body: JSON.stringify({ keep }) },
    token,
  );
  if (response.status !== 200) throw httpError(response.status, response.body);
  const body = response.body;
  const kept = Number(body?.kept);
  const pruned = Number(body?.pruned);
  const latestRevision = Number(body?.latestRevision);
  const oldestKeptRevision = Number(body?.oldestKeptRevision);
  if (![kept, pruned, latestRevision, oldestKeptRevision].every(Number.isFinite)) {
    throw new Error('Sync server returned an invalid prune result.');
  }
  const prunedRevisions = Array.isArray(body?.prunedRevisions)
    ? body.prunedRevisions.map((value) => Number(value)).filter((value) => Number.isFinite(value))
    : [];
  return { ok: true, kept, pruned, latestRevision, oldestKeptRevision, prunedRevisions };
}

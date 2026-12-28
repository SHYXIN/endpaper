import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Notebook, type SyncSnapshotData } from '../src/index.js';

const directories: string[] = [];
const closables: Array<{ close(): void }> = [];

function openTempNotebook(): { file: string; notebook: Notebook } {
  const dir = mkdtempSync(path.join(tmpdir(), 'endpaper-stamp-'));
  directories.push(dir);
  const file = path.join(dir, 'Notebook.sqlite');
  const notebook = Notebook.open(file);
  closables.push(notebook);
  return { file, notebook };
}

afterEach(() => {
  for (const item of closables.splice(0).reverse()) {
    try {
      item.close();
    } catch {
      // already closed
    }
  }
  for (const dir of directories.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

describe('P3-06 change stamp: data_version plus revision', () => {
  it('moves only revision for this connection and returns the same stamp to idle polls', () => {
    const { notebook: nb } = openTempNotebook();
    const before = nb.getChangeStamp();
    expect(before.dataVersion).toBe(nb.getDataVersion());
    expect(before.revision).toBe(nb.getRevision());
    const stateBefore = nb.getState();
    expect(stateBefore.dataVersion).toBe(before.dataVersion);
    expect(stateBefore.revision).toBe(before.revision);

    const own = nb.updateEntityFields('book-hobbit', { rating: 5 });
    expect(own.opIds).toHaveLength(1);
    const after = nb.getChangeStamp();
    // data_version is per connection: this connection's own commit moves the
    // op_log revision but does not move PRAGMA data_version.
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.dataVersion).toBe(before.dataVersion);
    expect(nb.getState().revision).toBe(after.revision);
    expect(nb.getState().dataVersion).toBe(after.dataVersion);

    // Polls with no external change are stable and write nothing.
    const operationsBefore = nb.listOps(5000).length;
    expect(nb.getChangeStamp()).toEqual(after);
    expect(nb.getChangeStamp()).toEqual(after);
    expect(JSON.stringify(nb.getState())).toBe(JSON.stringify(nb.getState()));
    nb.search('hobbit');
    expect(nb.listOps(5000).length).toBe(operationsBefore);
    expect(nb.getChangeStamp()).toEqual(after);
  });

  it('sees a second Notebook connection and a raw SQL write without an op_log row', () => {
    const { file, notebook: reader } = openTempNotebook();
    const writer = Notebook.open(file);
    closables.push(writer);

    // Warm the search cache before the external edit.
    expect(reader.search('The Hobbit').some((hit) => hit.id === 'book-hobbit' && hit.kind === 'entity')).toBe(true);
    const before = reader.getChangeStamp();

    writer.updateEntityFields('book-hobbit', { author: 'External Author' });
    const afterApi = reader.getChangeStamp();
    expect(afterApi.revision).toBeGreaterThan(before.revision);
    expect(afterApi.dataVersion).not.toBe(before.dataVersion);
    expect(reader.getEntity('book-hobbit')?.fields.author).toBe('External Author');
    expect(reader.search('External Author').some((hit) => hit.id === 'book-hobbit' && hit.kind === 'entity')).toBe(true);
    expect(reader.search('J. R. R. Tolkien').some((hit) => hit.id === 'book-hobbit')).toBe(false);

    // Polling again without a change returns the same token; state already
    // reflects both the write and the reloaded content.
    expect(reader.getChangeStamp()).toEqual(afterApi);
    expect(reader.getState().revision).toBe(afterApi.revision);
    expect(reader.getState().dataVersion).toBe(afterApi.dataVersion);

    // An outside connection edits fields_json directly. There is no new op,
    // so only data_version can announce this write.
    const raw = new DatabaseSync(file);
    try {
      const stampBeforeRaw = reader.getChangeStamp();
      const revisionBeforeRaw = reader.getRevision();
      const row = raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get('book-hobbit') as {
        fields_json: string;
      };
      const fields = JSON.parse(row.fields_json) as Record<string, unknown>;
      fields.author = 'Raw SQL Author';
      raw.prepare('UPDATE entities SET fields_json = ? WHERE id = ?').run(JSON.stringify(fields), 'book-hobbit');

      const afterRaw = reader.getChangeStamp();
      expect(afterRaw.revision).toBe(revisionBeforeRaw);
      expect(afterRaw.dataVersion).not.toBe(stampBeforeRaw.dataVersion);
      expect(reader.getEntity('book-hobbit')?.fields.author).toBe('Raw SQL Author');
      // The cached corpus must be rebuilt for the raw change too.
      expect(reader.search('Raw SQL Author').some((hit) => hit.id === 'book-hobbit')).toBe(true);
      expect(reader.search('External Author').some((hit) => hit.id === 'book-hobbit')).toBe(false);
      expect(reader.getChangeStamp()).toEqual(afterRaw);
    } finally {
      raw.close();
    }
  });

  it('invalidates the search corpus after own writes and after a same-revision sync import', () => {
    const { notebook: nb } = openTempNotebook();
    expect(nb.search('The Hobbit').some((hit) => hit.id === 'book-hobbit')).toBe(true);

    nb.updateEntityFields('book-hobbit', { author: 'Own Cache Author' });
    expect(nb.search('Own Cache Author').some((hit) => hit.id === 'book-hobbit')).toBe(true);

    // importSyncSnapshot replaces content on this connection. When its op_log
    // ends at the same id, neither revision nor data_version moves, so the
    // local content epoch has to invalidate cached reads on its own.
    const snapshot = nb.exportSyncSnapshot('stamp-notebook') as SyncSnapshotData;
    const revision = nb.getRevision();
    const dataVersion = nb.getDataVersion();
    const entity = snapshot.entities.find((candidate) => candidate.id === 'book-hobbit');
    expect(entity).toBeTruthy();
    entity!.fields = { ...entity!.fields, author: 'Same Revision Author' };
    nb.importSyncSnapshot(snapshot, 'stamp-notebook');
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getDataVersion()).toBe(dataVersion);
    expect(nb.search('Same Revision Author').some((hit) => hit.id === 'book-hobbit')).toBe(true);
    expect(nb.search('Own Cache Author').some((hit) => hit.id === 'book-hobbit')).toBe(false);
    expect(nb.getEntity('book-hobbit')?.fields.author).toBe('Same Revision Author');
  });

  it('invalidates cached search after approving a pending agent write (same revision)', () => {
    const { notebook: nb } = openTempNotebook();
    nb.createConnection('searchApproval', 'approval');
    const pending = nb.agentUpdateFields('searchApproval', 'book-hobbit', { author: 'Approved Pending Author' });
    expect(pending.status).toBe('pending');
    expect(pending.opIds).toHaveLength(1);
    // Warm the cache before approval; the pending op changed no content.
    expect(nb.search('Approved Pending Author').some((hit) => hit.id === 'book-hobbit')).toBe(false);
    const before = nb.getChangeStamp();
    nb.approveOp(pending.opIds[0]);
    const after = nb.getChangeStamp();
    // Approval appends no op id and uses the same connection, so only the local
    // content epoch can invalidate the cached corpus.
    expect(after.revision).toBe(before.revision);
    expect(after.dataVersion).toBe(before.dataVersion);
    expect(nb.search('Approved Pending Author').some((hit) => hit.id === 'book-hobbit')).toBe(true);
    expect(nb.getEntity('book-hobbit')?.fields.author).toBe('Approved Pending Author');
  });
});

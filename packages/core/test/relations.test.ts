import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FIELD_TYPES,
  Notebook,
  coerceFieldValue,
  defaultFieldsFor,
  fieldsForTagChange,
  normalizeTagFields,
  type FieldDef,
  type TagSchema,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-relations-'));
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

function addBookRelation(targetTag = 'task', key = 'nextTask'): TagSchema {
  const book = nb.getTag('book')!;
  return nb.updateTagSchema('book', [
    ...book.fields,
    { key, label: 'Next task', type: 'relation', targetTag },
  ]);
}

function tagRelation(key: string, targetTag: string): FieldDef {
  return { key, label: key, type: 'relation', targetTag, default: '' };
}

describe('relation fields', () => {
  it('accepts and rejects relation definitions, defaults them to empty and coerces only strings', () => {
    expect(FIELD_TYPES).toContain('relation');
    const [def] = normalizeTagFields([
      { key: 'nextTask', label: 'Next task', type: 'relation', targetTag: ' #Task ' },
    ]);
    expect(def).toEqual({
      key: 'nextTask',
      label: 'Next task',
      type: 'relation',
      targetTag: 'task',
      default: '',
    });
    const schema: TagSchema = { name: 'book', icon: 'tag', color: 'gray', fields: [def] };
    expect(defaultFieldsFor(schema)).toEqual({ nextTask: '' });
    expect(coerceFieldValue(def, '')).toBe('');
    expect(coerceFieldValue(def, 'task-library')).toBe('task-library');
    for (const bad of [1, null, undefined, true, {}, ['task']]) {
      expect(() => coerceFieldValue(def, bad)).toThrow(/expects an entity id/);
    }
    expect(() =>
      normalizeTagFields([{ key: 'nextTask', label: 'Next task', type: 'relation' }]),
    ).toThrow(/needs a target tag/);
    expect(() =>
      normalizeTagFields([{ key: 'nextTask', label: 'Next task', type: 'relation', targetTag: '   ' }]),
    ).toThrow(/needs a target tag/);
    expect(() =>
      normalizeTagFields([{ key: 'nextTask', label: 'Next task', type: 'relation', targetTag: 'bad tag' }]),
    ).toThrow(/Invalid tag name/);
    expect(() =>
      normalizeTagFields([{ key: 'nextTask', label: 'Next task', type: 'relation', targetTag: 42 }]),
    ).toThrow(/needs a target tag/);
    expect(() =>
      normalizeTagFields([{ key: 'note', label: 'Note', type: 'text', targetTag: 'task' }]),
    ).toThrow(/only set targetTag on a relation field/);
    expect(normalizeTagFields([{ key: 'note', label: 'Note', type: 'text' }])).toEqual([
      { key: 'note', label: 'Note', type: 'text' },
    ]);
  });

  it('validates relation targets on updateEntityFields and treats empty text as no link', () => {
    addBookRelation();
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('');
    const revision = nb.getRevision();
    expect(() => nb.updateEntityFields('book-hobbit', { nextTask: 'missing-id' })).toThrow(
      /points to a missing entity/,
    );
    expect(() => nb.updateEntityFields('book-hobbit', { nextTask: 'book-secret-garden' })).toThrow(
      /must point to a #task entity/,
    );
    expect(() => nb.updateEntityFields('book-hobbit', { nextTask: 5 })).toThrow(/expects an entity id/);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('');

    const result = nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    expect(result.status).toBe('applied');
    expect(result.entity!.fields.nextTask).toBe('task-library');
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');
    expect(nb.listOps()[0]).toMatchObject({
      action: 'update_field',
      targetId: 'book-hobbit',
      field: 'nextTask',
      newValue: 'task-library',
    });

    nb.updateEntityFields('book-hobbit', { nextTask: '' });
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('');
  });

  it('keeps a stored relation id after its target is deleted and still allows unrelated edits', () => {
    addBookRelation();
    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    nb.deleteTag('task');
    expect(nb.getTag('task')).toBeNull();
    expect(nb.getEntity('task-library')).toBeNull();
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');
    expect(nb.listEntities({ tag: 'book' }).find((entity) => entity.id === 'book-hobbit')!.fields.nextTask).toBe(
      'task-library',
    );

    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library', status: 'Finished' });
    expect(nb.getEntity('book-hobbit')!.fields).toMatchObject({
      nextTask: 'task-library',
      status: 'Finished',
    });
    expect(() => nb.updateEntityFields('book-hobbit', { nextTask: 'task-vet' })).toThrow(
      /points to a missing entity/,
    );
  });

  it('validates relation targets when setBlockTag retags a block', () => {
    addBookRelation();
    nb.ensureTag('reading');
    nb.updateTagSchema('reading', [tagRelation('nextTask', 'task')]);
    nb.ensureTag('note');

    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    expect(nb.setBlockTag('book-hobbit', 'reading')).toMatchObject({
      tag: 'reading',
      fields: { nextTask: 'task-library' },
    });

    nb.updateEntityFields('book-secret-garden', { nextTask: 'task-pie' });
    nb.setBlockTag('task-pie', 'note');
    expect(() => nb.setBlockTag('book-secret-garden', 'reading')).toThrow(/must point to a #task entity/);
    expect(nb.getEntity('book-secret-garden')).toMatchObject({
      tag: 'book',
      fields: { nextTask: 'task-pie' },
    });

    nb.updateEntityFields('book-left-hand', { nextTask: 'task-vet' });
    nb.deleteTag('task');
    expect(() => nb.setBlockTag('book-left-hand', 'reading')).toThrow(/points to a missing entity/);
    expect(nb.setBlockTag('book-earthsea', 'reading')).toMatchObject({
      tag: 'reading',
      fields: { nextTask: '' },
    });
  });

  it('validates savePage retags, keeps same-target relation ids and drops other targets', () => {
    addBookRelation();
    nb.ensureTag('reading');
    nb.updateTagSchema('reading', [tagRelation('nextTask', 'task')]);
    nb.ensureTag('other');
    nb.updateTagSchema('other', [tagRelation('nextTask', 'book')]);
    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    nb.updateEntityFields('book-secret-garden', { nextTask: 'task-pie' });

    const inputs = (pageId: string, retag: Record<string, string | null>) =>
      nb.getPage(pageId).blocks.map(({ id, kind, text, tag, depth }) => ({
        id,
        kind,
        text,
        tag: retag[id] !== undefined ? retag[id] : tag,
        depth,
      }));

    nb.savePage('page-today', inputs('page-today', { 'book-hobbit': 'reading', 'book-secret-garden': 'other' }));
    expect(nb.getEntity('book-hobbit')).toMatchObject({ tag: 'reading', fields: { nextTask: 'task-library' } });
    expect(nb.getEntity('book-secret-garden')).toMatchObject({ tag: 'other', fields: { nextTask: '' } });

    nb.savePage('page-today', inputs('page-today', { 'book-secret-garden': 'book' }));
    nb.updateEntityFields('book-secret-garden', { nextTask: 'task-pie' });
    nb.updateEntityFields('book-left-hand', { nextTask: 'task-vet' });
    nb.deleteTag('task');
    const revision = nb.getRevision();
    expect(() => nb.savePage('page-reading', inputs('page-reading', { 'book-left-hand': 'reading' }))).toThrow(
      /points to a missing entity/,
    );
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getEntity('book-left-hand')).toMatchObject({ tag: 'book', fields: { nextTask: 'task-vet' } });

    nb.savePage('page-reading', inputs('page-reading', { 'book-earthsea': 'reading' }));
    expect(nb.getEntity('book-earthsea')).toMatchObject({ tag: 'reading', fields: { nextTask: '' } });
  });

  it('validates agent field patches and entity creation before queueing anything', () => {
    addBookRelation();
    nb.createConnection('claude', 'approval');
    nb.createConnection('codex', 'direct');

    const revision = nb.getRevision();
    expect(() => nb.agentUpdateFields('claude', 'book-hobbit', { nextTask: 'ghost' })).toThrow(
      /points to a missing entity/,
    );
    expect(() => nb.agentUpdateFields('codex', 'book-hobbit', { nextTask: 'book-left-hand' })).toThrow(
      /must point to a #task entity/,
    );
    expect(nb.getRevision()).toBe(revision);

    const queued = nb.agentUpdateFields('claude', 'book-hobbit', { nextTask: 'task-library' });
    expect(queued.status).toBe('pending');
    expect(queued.entity!.fields.nextTask).toBe('');
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('');
    nb.approveOp(queued.opIds[0]);
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');

    const applied = nb.agentUpdateFields('codex', 'book-hobbit', { nextTask: 'task-vet' });
    expect(applied.status).toBe('applied');
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-vet');

    const beforeBadCreate = nb.getRevision();
    expect(() =>
      nb.agentCreateEntity('claude', { tag: 'book', text: 'Bad link', fields: { nextTask: 'ghost' } }),
    ).toThrow(/points to a missing entity/);
    expect(() =>
      nb.agentCreateEntity('claude', { tag: 'book', text: 'Bad link', fields: { nextTask: 'book-left-hand' } }),
    ).toThrow(/must point to a #task entity/);
    expect(nb.getRevision()).toBe(beforeBadCreate);

    const pendingCreate = nb.agentCreateEntity('claude', {
      tag: 'book',
      text: 'Linked book',
      fields: { nextTask: 'task-library' },
    });
    expect(pendingCreate.status).toBe('pending');
    expect(nb.listEntities({ query: 'Linked book' })).toHaveLength(0);
    nb.approveOp(pendingCreate.opIds[0]);
    expect(nb.listEntities({ query: 'Linked book' })[0].fields.nextTask).toBe('task-library');

    const directEmpty = nb.agentCreateEntity('codex', { tag: 'book', text: 'Unlinked book' });
    expect(directEmpty.status).toBe('applied');
    expect(directEmpty.entity!.fields.nextTask).toBe('');
  });

  it('keeps relation values across schema edits and retags only while the target tag stays the same', () => {
    const oldSchema: TagSchema = {
      name: 'a',
      icon: 'tag',
      color: 'gray',
      fields: [tagRelation('next', 'task')],
    };
    const same: TagSchema = { ...oldSchema, name: 'b', fields: [tagRelation('next', 'task')] };
    const different: TagSchema = { ...oldSchema, name: 'c', fields: [tagRelation('next', 'book')] };
    expect(fieldsForTagChange({ next: 'task-vet' }, oldSchema, same)).toEqual({ next: 'task-vet' });
    expect(fieldsForTagChange({ next: 'task-vet' }, oldSchema, different)).toEqual({ next: '' });
    expect(fieldsForTagChange({ next: 'task-vet' }, undefined, same)).toEqual({ next: '' });
    expect(fieldsForTagChange({ next: 42 }, oldSchema, same)).toEqual({ next: '' });
    expect(fieldsForTagChange({ next: '' }, oldSchema, same)).toEqual({ next: '' });
    expect(fieldsForTagChange({ next: 'task-vet' }, { ...oldSchema, fields: [] }, same)).toEqual({ next: '' });

    const bookBefore = nb.getTag('book')!;
    nb.updateTagSchema('book', [...bookBefore.fields, tagRelation('nextTask', 'task')]);
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('');
    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });

    nb.updateTagSchema(
      'book',
      nb.getTag('book')!.fields.map((field) =>
        field.key === 'nextTask' ? { ...field, label: 'Follow-up' } : field,
      ),
    );
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');

    nb.updateTagSchema(
      'book',
      nb.getTag('book')!.fields.map((field) =>
        field.key === 'nextTask' ? { ...field, targetTag: 'project' } : field,
      ),
    );
    expect(nb.getTag('book')!.fields.find((field) => field.key === 'nextTask')!.targetTag).toBe('project');
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('');

    const retargetOp = nb.listOps()[0];
    expect(retargetOp.action).toBe('update_tag_schema');
    nb.undoOp(retargetOp.id);
    expect(nb.getTag('book')!.fields.find((field) => field.key === 'nextTask')!.targetTag).toBe('task');
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');
  });

  it('renameTag updates targetTag in every schema, including self, and undo restores the old names', () => {
    addBookRelation();
    const bookBefore = nb.getTag('book')!.fields;
    const task = nb.getTag('task')!;
    nb.updateTagSchema('task', [...task.fields, tagRelation('dependsOn', 'task')]);
    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    nb.updateEntityFields('task-vet', { dependsOn: 'task-pie' });

    const renamed = nb.renameTag('task', 'chore');
    expect(renamed.name).toBe('chore');
    expect(nb.getTag('book')!.fields.find((field) => field.key === 'nextTask')!.targetTag).toBe('chore');
    expect(nb.getTag('chore')!.fields.find((field) => field.key === 'dependsOn')!.targetTag).toBe('chore');
    expect(nb.getTag('book')!.fields.slice(0, -1)).toEqual(bookBefore.slice(0, -1));
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');
    expect(nb.getEntity('task-vet')!.fields.dependsOn).toBe('task-pie');

    nb.updateEntityFields('book-secret-garden', { nextTask: 'task-vet' });
    expect(nb.getEntity('book-secret-garden')!.fields.nextTask).toBe('task-vet');
    expect(() => nb.updateEntityFields('book-secret-garden', { nextTask: 'book-left-hand' })).toThrow(
      /must point to a #chore entity/,
    );

    const op = nb.listOps().find((candidate) => candidate.action === 'rename_tag')!;
    const oldPayload = op.oldValue as { schemas?: Array<{ tag: string; fields: FieldDef[] }> };
    const newPayload = op.newValue as { schemas?: Array<{ tag: string; fields: FieldDef[] }> };
    expect(oldPayload.schemas?.map((entry) => entry.tag)).toEqual(['book', 'task']);
    expect(newPayload.schemas?.map((entry) => entry.tag)).toEqual(['book', 'chore']);
    const relationTargets = (payload: { schemas?: Array<{ tag: string; fields: FieldDef[] }> }) =>
      Object.fromEntries(
        (payload.schemas ?? []).map((entry) => [
          entry.tag,
          entry.fields.find((field) => field.type === 'relation')?.targetTag,
        ]),
      );
    expect(relationTargets(oldPayload)).toEqual({ book: 'task', task: 'task' });
    expect(relationTargets(newPayload)).toEqual({ book: 'chore', chore: 'chore' });

    nb.undoOp(op.id);
    expect(nb.getTag('chore')).toBeNull();
    expect(nb.getTag('task')).not.toBeNull();
    expect(nb.getTag('book')!.fields.find((field) => field.key === 'nextTask')!.targetTag).toBe('task');
    expect(nb.getTag('task')!.fields.find((field) => field.key === 'dependsOn')!.targetTag).toBe('task');
    expect(nb.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');
    expect(nb.getEntity('task-vet')!.fields.dependsOn).toBe('task-pie');
  });

  it('undoes a legacy rename_tag payload without schema snapshots and still retargets relations', () => {
    addBookRelation();
    nb.renameTag('task', 'chore');
    const snapshot = nb.exportSyncSnapshot('legacy-rename');
    const renameOp = snapshot.opLog.find((op) => op.action === 'rename_tag')!;
    delete (renameOp.oldValue as Record<string, unknown>).schemas;
    delete (renameOp.newValue as Record<string, unknown>).schemas;

    const other = Notebook.open(path.join(dir, 'Legacy.sqlite'));
    try {
      other.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'legacy-rename');
      expect(other.getTag('book')!.fields.find((field) => field.key === 'nextTask')!.targetTag).toBe(
        'chore',
      );
      other.undoOp(renameOp.id);
      expect(other.getTag('chore')).toBeNull();
      expect(other.getTag('task')).not.toBeNull();
      expect(other.getTag('book')!.fields.find((field) => field.key === 'nextTask')!.targetTag).toBe('task');
    } finally {
      other.close();
    }
  });

  it('round-trips relation field definitions and stored ids through sync snapshots', () => {
    addBookRelation();
    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    const snapshot = nb.exportSyncSnapshot('relations-sync');
    const relationDef = snapshot.tags
      .find((tag) => tag.name === 'book')!
      .fields.find((field) => field.key === 'nextTask')!;
    expect(relationDef).toMatchObject({ type: 'relation', targetTag: 'task', default: '' });
    expect(snapshot.entities.find((entity) => entity.id === 'book-hobbit')!.fields.nextTask).toBe(
      'task-library',
    );

    const other = Notebook.open(path.join(dir, 'Other.sqlite'));
    try {
      other.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'relations-sync');
      expect(other.getTag('book')!.fields.find((field) => field.key === 'nextTask')).toEqual(relationDef);
      expect(other.getEntity('book-hobbit')!.fields.nextTask).toBe('task-library');
      expect(() => other.updateEntityFields('book-hobbit', { nextTask: 'book-left-hand' })).toThrow(
        /must point to a #task entity/,
      );
    } finally {
      other.close();
    }
  });

  it('shows relation target names in search and Markdown export', () => {
    addBookRelation();
    nb.updateEntityFields('book-hobbit', { nextTask: 'task-library' });
    const hits = nb.search('Return the library books');
    expect(
      hits.some(
        (hit) => hit.kind === 'entity' && hit.id === 'book-hobbit' && hit.snippet === 'Next task: Return the library books',
      ),
    ).toBe(true);
    const markdown = nb.exportMarkdown();
    expect(markdown).toContain('Next task: Return the library books');
    expect(markdown).not.toContain('Next task: task-library');
  });
});

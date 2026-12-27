import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Notebook } from '@endpaper/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cliPath = path.resolve('packages/mcp/dist/cli.js');

let dir: string;
let file: string;
let nb: Notebook;
const transports: StdioClientTransport[] = [];
const clients: Client[] = [];

function childEnv(token?: string): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([, value]): value is string => value !== undefined),
  );
  delete env.ENDPAPER_CONNECTION_TOKEN;
  if (token !== undefined) env.ENDPAPER_CONNECTION_TOKEN = token;
  return env;
}

async function connect(
  connection: string,
  notebookFile = file,
  options: { token?: string; envToken?: string; tokenFlag?: '--token' | '--connection-token' } = {},
) {
  const args = [cliPath, '--notebook', notebookFile, '--connection', connection];
  if (options.token !== undefined) args.push(options.tokenFlag ?? '--token', options.token);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: childEnv(options.envToken),
    stderr: 'pipe',
  });
  transports.push(transport);
  const client = new Client({ name: 'endpaper-test-client', version: '1.0.0' });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function parseResult(result: { content?: unknown; isError?: boolean }) {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content?.[0]?.text ?? '';
  if (result.isError) return { error: text };
  return JSON.parse(text);
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return parseResult((await client.callTool({ name, arguments: args })) as { content?: unknown; isError?: boolean });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-mcp-'));
  file = path.join(dir, 'Notebook.sqlite');
  nb = Notebook.open(file);
  nb.createConnection('claude', 'approval');
  nb.createConnection('codex', 'direct');
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.close();
    } catch {
      // ignore
    }
  }
  for (const transport of transports.splice(0)) {
    try {
      await transport.close();
    } catch {
      // ignore
    }
  }
  try {
    nb.close();
  } catch {
    // ignore
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('MCP server', () => {
  it('exposes exactly the ten agreed tools', async () => {
    const client = await connect('claude');
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      'list_tags',
      'search_entities',
      'get_entity',
      'create_entity',
      'update_entity_fields',
      'get_recent_changes',
      'list_pages',
      'get_page',
      'get_tag_schema',
      'update_tag_schema',
    ]);
  });

  it('reads tags, searches entities, gets one entity and returns clear tool errors', async () => {
    const client = await connect('claude');
    const tags = await call(client, 'list_tags');
    expect(tags.connection.name).toBe('claude');
    expect(tags.tags.map((t: { name: string }) => t.name)).toEqual(['book', 'project', 'task']);
    expect(tags.tags.find((t: { name: string }) => t.name === 'book').count).toBe(4);

    const books = await call(client, 'search_entities', { tag: 'book' });
    expect(books.count).toBe(4);
    expect(books.entities[0]).toMatchObject({ tag: 'book' });
    const tolkien = await call(client, 'search_entities', { query: 'tolkien' });
    expect(tolkien.entities).toHaveLength(1);
    expect(tolkien.entities[0].name).toBe('The Hobbit');

    const one = await call(client, 'get_entity', { id: 'book-hobbit' });
    expect(one.entity).toMatchObject({
      id: 'book-hobbit',
      tag: 'book',
      name: 'The Hobbit',
      fields: { author: 'J. R. R. Tolkien', status: 'Up next', rating: 4 },
    });
    const missing = await call(client, 'get_entity', { id: 'nope' });
    expect(missing.error).toMatch(/Entity not found/);
    const badField = await call(client, 'update_entity_fields', { id: 'book-hobbit', fields: { status: 'Nope' } });
    expect(badField.error).toMatch(/expects one of/);
  });

  it('queues writes from an approval connection until approved, then signs and undoes them', async () => {
    const client = await connect('claude');
    const queued = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { status: 'Reading' },
    });
    expect(queued.status).toBe('pending');
    expect(queued.message).toMatch(/Queued for approval/);
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Up next');

    const recent = await call(client, 'get_recent_changes', { status: 'pending' });
    expect(recent.changes).toHaveLength(1);
    expect(recent.changes[0]).toMatchObject({ actorKind: 'agent', actorName: 'claude', status: 'pending' });
    expect(recent.changes[0].summary).toContain('Agent claude changed Status of #book "The Hobbit" from "Up next" to "Reading"');

    nb.approveOp(queued.opIds[0]);
    const got = await call(client, 'get_entity', { id: 'book-hobbit' });
    expect(got.entity.fields.status).toBe('Reading');
    const applied = await call(client, 'get_recent_changes', { limit: 5 });
    expect(applied.changes.find((op: { id: number }) => op.id === queued.opIds[0]).status).toBe('applied');

    const undo = nb.undoOp(queued.opIds[0]);
    expect(undo.actorKind).toBe('human');
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Up next');
  });

  it('applies direct writes immediately with agent attribution and supports create_entity', async () => {
    const client = await connect('codex');
    const applied = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { rating: 2 },
    });
    expect(applied.status).toBe('applied');
    expect(applied.entity.fields.rating).toBe(2);
    const reread = await call(client, 'get_entity', { id: 'book-hobbit' });
    expect(reread.entity.fields.rating).toBe(2);

    const created = await call(client, 'create_entity', {
      tag: 'task',
      text: 'Call the plumber',
      fields: { due: 'Mon' },
    });
    expect(created.status).toBe('applied');
    expect(created.entity).toMatchObject({
      tag: 'task',
      name: 'Call the plumber',
      fields: { status: 'To do', due: 'Mon' },
    });
    const found = await call(client, 'search_entities', { query: 'plumber' });
    expect(found.entities).toHaveLength(1);
    const recent = await call(client, 'get_recent_changes', { limit: 10 });
    const createOp = recent.changes.find((op: { action: string }) => op.action === 'create_entity');
    expect(createOp).toMatchObject({ actorKind: 'agent', actorName: 'codex', status: 'applied' });
    expect(createOp.summary).toBe('Agent codex created #task "Call the plumber"');
  });

  it('queues create_entity from an approval connection and materializes it after approval', async () => {
    const client = await connect('claude');
    const queued = await call(client, 'create_entity', {
      tag: 'book',
      text: 'The Dispossessed',
      fields: { author: 'Ursula K. Le Guin' },
    });
    expect(queued.status).toBe('pending');
    expect(queued.entity).toBeNull();
    expect(nb.listEntities({ query: 'dispossessed' })).toHaveLength(0);

    nb.approveOp(queued.opIds[0]);
    const found = await call(client, 'search_entities', { query: 'dispossessed' });
    expect(found.entities).toHaveLength(1);
    expect(found.entities[0].fields.author).toBe('Ursula K. Le Guin');
  });

  it('validates relation targets through the MCP field and entity write tools', async () => {
    nb.updateTagSchema('book', [
      ...nb.getTag('book')!.fields,
      { key: 'nextTask', label: 'Next task', type: 'relation', targetTag: 'task' },
    ]);
    const client = await connect('codex');
    const missing = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { nextTask: 'ghost' },
    });
    expect(missing.error).toMatch(/points to a missing entity/);
    const wrongTag = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { nextTask: 'book-left-hand' },
    });
    expect(wrongTag.error).toMatch(/must point to a #task entity/);
    expect(nb.getEntity('book-hobbit')?.fields.nextTask).toBe('');

    const applied = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { nextTask: 'task-library' },
    });
    expect(applied.status).toBe('applied');
    expect(applied.entity.fields.nextTask).toBe('task-library');

    const badCreate = await call(client, 'create_entity', {
      tag: 'book',
      text: 'Bad link',
      fields: { nextTask: 'ghost' },
    });
    expect(badCreate.error).toMatch(/points to a missing entity/);
    const created = await call(client, 'create_entity', {
      tag: 'book',
      text: 'Linked book',
      fields: { nextTask: 'task-library' },
    });
    expect(created.status).toBe('applied');
    expect(created.entity.fields.nextTask).toBe('task-library');
  });

  it('returns computed formula and rollup fields from reads and rejects writes to them', async () => {
    nb.updateTagSchema('book', [
      ...nb.getTag('book')!.fields,
      { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' },
    ]);
    nb.updateTagSchema('task', [
      ...nb.getTag('task')!.fields,
      { key: 'book', label: 'Book', type: 'relation', targetTag: 'book' },
      {
        key: 'bookRating',
        label: 'Book rating',
        type: 'rollup',
        rollup: { relationKey: 'book', fieldKey: 'rating', aggregate: 'avg' },
      },
    ]);
    nb.updateEntityFields('task-vet', { book: 'book-hobbit' });
    const client = await connect('codex');

    const tags = await call(client, 'list_tags');
    expect(tags.tags.find((tag: { name: string }) => tag.name === 'book').fields).toContainEqual({
      key: 'doubleRating',
      label: 'Double rating',
      type: 'formula',
      formula: 'rating * 2',
    });
    const book = await call(client, 'get_entity', { id: 'book-hobbit' });
    expect(book.entity.fields).toMatchObject({ rating: 4, doubleRating: 8 });
    const books = await call(client, 'search_entities', { tag: 'book' });
    expect(
      books.entities.find((entity: { id: string }) => entity.id === 'book-hobbit').fields.doubleRating,
    ).toBe(8);
    const task = await call(client, 'get_entity', { id: 'task-vet' });
    expect(task.entity.fields).toMatchObject({ book: 'book-hobbit', bookRating: 4 });

    const rejected = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { doubleRating: 99 },
    });
    expect(rejected.error).toMatch(/computed and read-only/);
    expect(nb.getEntity('book-hobbit')?.fields.doubleRating).toBe(8);

    const applied = await call(client, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { rating: 5 },
    });
    expect(applied.entity.fields.doubleRating).toBe(10);
    expect((await call(client, 'get_entity', { id: 'task-vet' })).entity.fields.bookRating).toBe(5);
  });

  it('fails fast when the connection is not registered', () => {
    const result = spawnSync(process.execPath, [cliPath, '--notebook', file, '--connection', 'ghost'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('not registered');
  });
});

describe('MCP pages and schemas', () => {
  it('lists pages in canonical order and reads page content blocks with parent ids in tree order', async () => {
    const client = await connect('claude');
    const pages = await call(client, 'list_pages');
    expect(pages.connection.name).toBe('claude');
    expect(pages.pages).toEqual(nb.listPages());
    expect(pages.pages.map((page: { id: string }) => page.id)).toEqual(['page-today', 'page-reading']);

    const got = await call(client, 'get_page', { pageId: 'page-today' });
    expect(got.connection.name).toBe('claude');
    expect(got.page).toEqual(nb.listPages().find((page) => page.id === 'page-today'));
    expect(got.blocks).toEqual(nb.getPageContent('page-today').blocks);
    expect(got.blocks).toHaveLength(13);
    expect(got.blocks[0]).toEqual({
      id: 'b-intro',
      parentId: 'page-today',
      position: 0,
      kind: 'paragraph',
      text: 'Rain all morning. Tea on the porch, then a first coat of paint on the Garden shed door before anyone else was up.',
      tag: null,
    });
    expect(got.blocks.map((block: { id: string }) => block.id)).toEqual([
      'b-intro',
      'b-reading',
      'book-hobbit',
      'b-hobbit-note',
      'book-secret-garden',
      'b-week',
      'task-vet',
      'task-pie',
      'task-library',
      'b-evening',
      'b-evening-text',
      'project-bakery',
      'b-bakery-note',
    ]);
    expect(got.blocks.find((block: { id: string }) => block.id === 'b-hobbit-note')).toMatchObject({
      parentId: 'book-hobbit',
      position: 0,
      kind: 'paragraph',
      tag: null,
    });
    expect(got.blocks.find((block: { id: string }) => block.id === 'book-hobbit')).toMatchObject({
      parentId: 'page-today',
      position: 2,
      kind: 'bullet',
      text: 'The Hobbit',
      tag: 'book',
    });
    expect(got.blocks.some((block: { kind: string }) => block.kind === 'page')).toBe(false);
    expect(got.blocks.some((block: { id: string }) => block.id === 'page-today')).toBe(false);

    const missing = await call(client, 'get_page', { pageId: 'page-missing' });
    expect(missing.error).toMatch(/Page not found: page-missing/);
    expect(missing.blocks).toBeUndefined();
    const nonPage = await call(client, 'get_page', { pageId: 'book-hobbit' });
    expect(nonPage.error).toMatch(/Page not found: book-hobbit/);
    const empty = await call(client, 'get_page', { pageId: '' });
    expect(empty.error).toMatch(/Argument "pageId" must be a non-empty string/);

    // Writes from another process are visible on the next call without reconnecting.
    const revisionBefore = nb.getRevision();
    const fresh = nb.createPage('Fresh agent page');
    nb.savePage(fresh.id, [
      { id: 'fresh-agent-block', kind: 'paragraph', text: 'Fresh paragraph', tag: null, depth: 0 },
    ]);
    expect(nb.getRevision()).toBeGreaterThan(revisionBefore);
    const pagesAfter = await call(client, 'list_pages');
    expect(pagesAfter.pages).toEqual(nb.listPages());
    expect(pagesAfter.pages.find((page: { id: string }) => page.id === fresh.id)).toMatchObject({
      title: 'Fresh agent page',
      parentId: null,
    });
    const freshRead = await call(client, 'get_page', { pageId: fresh.id });
    expect(freshRead.blocks).toEqual([
      {
        id: 'fresh-agent-block',
        parentId: fresh.id,
        position: 0,
        kind: 'paragraph',
        text: 'Fresh paragraph',
        tag: null,
      },
    ]);
  });

  it('reads a normalized tag schema, rejects a missing tag, and reflects another process schema edit', async () => {
    const client = await connect('claude');
    const before = await call(client, 'get_tag_schema', { tag: '#BOOK' });
    expect(before.connection.name).toBe('claude');
    expect(before.schema).toEqual(nb.getTag('book'));
    expect(before.schema).toMatchObject({ name: 'book', icon: 'book', color: 'green' });
    expect(before.schema.fields.map((field: { key: string }) => field.key)).toEqual(['author', 'status', 'rating']);

    const fields = [...before.schema.fields, { key: 'shelf', label: 'Shelf', type: 'text', default: 'Unread' }];
    nb.updateTagSchema('book', fields);
    const after = await call(client, 'get_tag_schema', { tag: 'book' });
    expect(after.schema.fields).toEqual(nb.getTag('book')!.fields);
    expect(after.schema.fields.find((field: { key: string }) => field.key === 'shelf')).toEqual({
      key: 'shelf',
      label: 'Shelf',
      type: 'text',
      default: 'Unread',
    });

    const missing = await call(client, 'get_tag_schema', { tag: 'ghost' });
    expect(missing.error).toBe('Tag not found: #ghost');
    expect(missing.schema).toBeUndefined();
    const invalid = await call(client, 'get_tag_schema', { tag: 'bad tag!' });
    expect(invalid.error).toMatch(/Invalid tag name/);
  });

  it('queues an approval schema update through MCP, keeps state until approved, and supports reject, undo and redo', async () => {
    const client = await connect('claude');
    const initial = (await call(client, 'get_tag_schema', { tag: 'book' })).schema;
    const beforeFields = { ...nb.getEntity('book-hobbit')!.fields };
    const nextFields = [
      ...initial.fields.filter((field: { key: string }) => field.key !== 'author'),
      { key: 'shelf', label: 'Shelf', type: 'text', default: 'Unread' },
    ];
    const beforeOps = nb.listOps(500).length;
    const queued = await call(client, 'update_tag_schema', { tag: 'book', fields: nextFields });
    expect(queued.connection.name).toBe('claude');
    expect(queued.status).toBe('pending');
    expect(queued.opIds).toHaveLength(1);
    expect(queued.schema.fields).toEqual(initial.fields);
    expect(queued.pendingSchema.fields).toEqual(nextFields);
    expect(queued.message).toMatch(/Queued for approval as change #/);
    expect(nb.listOps(500)).toHaveLength(beforeOps + 1);
    expect(nb.getTag('book')!.fields).toEqual(initial.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);

    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(initial.fields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields).toEqual(beforeFields);
    const pending = await call(client, 'get_recent_changes', { status: 'pending' });
    const pendingOp = pending.changes.find((change: { id: number }) => change.id === queued.opIds[0]);
    expect(pendingOp).toMatchObject({
      action: 'update_tag_schema',
      actorKind: 'agent',
      actorName: 'claude',
      status: 'pending',
      summary: 'Agent claude updated the fields of #book (3 to 3 fields)',
    });

    nb.approveOp(queued.opIds[0]);
    const afterApprove = await call(client, 'get_tag_schema', { tag: 'book' });
    expect(afterApprove.schema.fields.map((field: { key: string }) => field.key)).toEqual(['status', 'rating', 'shelf']);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields).toEqual({
      status: 'Up next',
      rating: 4,
      shelf: 'Unread',
    });

    const undo = nb.undoOp(queued.opIds[0]);
    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(initial.fields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields).toEqual(beforeFields);
    nb.redoOp(undo.id);
    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(nextFields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields.shelf).toBe('Unread');

    const proposedAgain = [...nextFields, { key: 'extra', label: 'Extra', type: 'text', default: '' }];
    const rejectedQueue = await call(client, 'update_tag_schema', { tag: 'book', fields: proposedAgain });
    expect(rejectedQueue.status).toBe('pending');
    nb.rejectOp(rejectedQueue.opIds[0]);
    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(nextFields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields).toEqual({
      status: 'Up next',
      rating: 4,
      shelf: 'Unread',
    });
    const rejected = await call(client, 'get_recent_changes', { status: 'rejected' });
    expect(
      rejected.changes.find((change: { id: number }) => change.id === rejectedQueue.opIds[0]),
    ).toMatchObject({ action: 'update_tag_schema', actorKind: 'agent', actorName: 'claude', status: 'rejected' });
  });

  it('applies a direct schema update immediately with attribution, formula values and undo/redo', async () => {
    const client = await connect('codex');
    const initial = (await call(client, 'get_tag_schema', { tag: 'book' })).schema;
    const nextFields = [
      ...initial.fields,
      { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' },
    ];
    const applied = await call(client, 'update_tag_schema', { tag: 'book', fields: nextFields });
    expect(applied.connection.name).toBe('codex');
    expect(applied.status).toBe('applied');
    expect(applied.opIds).toHaveLength(1);
    expect(applied.pendingSchema).toBeUndefined();
    expect(applied.schema.fields).toEqual(nextFields);
    expect(applied.message).toBe('Updated the fields of #book.');
    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(nextFields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields).toMatchObject({
      rating: 4,
      doubleRating: 8,
    });
    const recent = await call(client, 'get_recent_changes', { limit: 20 });
    expect(recent.changes.find((change: { id: number }) => change.id === applied.opIds[0])).toMatchObject({
      action: 'update_tag_schema',
      actorKind: 'agent',
      actorName: 'codex',
      status: 'applied',
      summary: 'Agent codex updated the fields of #book (3 to 4 fields)',
    });

    const undo = nb.undoOp(applied.opIds[0]);
    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(initial.fields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields.doubleRating).toBeUndefined();
    nb.redoOp(undo.id);
    expect((await call(client, 'get_tag_schema', { tag: 'book' })).schema.fields).toEqual(nextFields);
    expect((await call(client, 'get_entity', { id: 'book-hobbit' })).entity.fields.doubleRating).toBe(8);

    const noChange = await call(client, 'update_tag_schema', { tag: 'book', fields: nextFields });
    expect(noChange).toMatchObject({ status: 'applied', opIds: [], message: 'No schema changes.' });
    expect(noChange.schema.fields).toEqual(nextFields);
  });

  it('returns readable MCP errors for invalid schema fields and unknown tags without writing an op', async () => {
    const client = await connect('codex');
    const beforeSchema = nb.getTag('book')!;
    const beforeFields = nb.getEntity('book-hobbit')!.fields;
    const revision = nb.getRevision();
    const ops = nb.listOps(500).length;

    const notArray = await call(client, 'update_tag_schema', { tag: 'book', fields: { bad: true } });
    expect(notArray.error).toMatch(/Argument "fields" must be an array/);
    const missingFields = await call(client, 'update_tag_schema', { tag: 'book' });
    expect(missingFields.error).toMatch(/Argument "fields" must be an array/);
    const badKey = await call(client, 'update_tag_schema', {
      tag: 'book',
      fields: [{ key: 'bad key', label: 'Bad', type: 'text' }],
    });
    expect(badKey.error).toMatch(/must start with a letter/);
    const badFormula = await call(client, 'update_tag_schema', {
      tag: 'book',
      fields: [{ key: 'f', label: 'F', type: 'formula', formula: '1 +' }],
    });
    expect(badFormula.error).toMatch(/invalid syntax/i);
    const badRelation = await call(client, 'update_tag_schema', {
      tag: 'book',
      fields: [{ key: 'rel', label: 'Rel', type: 'relation' }],
    });
    expect(badRelation.error).toMatch(/needs a target tag/);
    const badRollup = await call(client, 'update_tag_schema', {
      tag: 'book',
      fields: [
        {
          key: 'roll',
          label: 'Roll',
          type: 'rollup',
          rollup: { relationKey: 'rel', fieldKey: 'rating', aggregate: 'median' },
        },
      ],
    });
    expect(badRollup.error).toMatch(/invalid aggregate/);
    const missingTag = await call(client, 'update_tag_schema', { tag: 'ghost', fields: nb.getTag('book')!.fields });
    expect(missingTag.error).toMatch(/Tag not found: #ghost/);

    expect(nb.getRevision()).toBe(revision);
    expect(nb.listOps(500)).toHaveLength(ops);
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    // The server is still alive after tool errors.
    expect((await call(client, 'list_tags')).tags).toHaveLength(3);
  });
});

describe('MCP connection tokens', () => {
  it('requires the matching per-connection token once set and leaves unauthenticated legacy connections working', async () => {
    nb.createConnection('legacy', 'approval');
    const tokenA = nb.setConnectionToken('claude').token;
    const tokenB = nb.setConnectionToken('codex').token;
    const beforeSchema = nb.getTag('book')!;
    const wrongToken = 'wrong-token-0123456789abcdef';

    const legacy = await connect('legacy');
    const legacyTags = await call(legacy, 'list_tags');
    expect(legacyTags.connection.name).toBe('legacy');
    expect(legacyTags.tags).toHaveLength(3);
    const legacyRead = await call(legacy, 'list_pages');
    expect(legacyRead.pages.map((page: { id: string }) => page.id)).toEqual(['page-today', 'page-reading']);

    const missing = await connect('claude');
    const deniedList = await call(missing, 'list_tags');
    expect(deniedList.error).toMatch(/^Unauthorized:/);
    expect(deniedList.tags).toBeUndefined();
    const deniedPage = await call(missing, 'get_page', { pageId: 'page-today' });
    expect(deniedPage.error).toMatch(/^Unauthorized:/);
    expect(deniedPage.blocks).toBeUndefined();
    const deniedSchemaRead = await call(missing, 'get_tag_schema', { tag: 'book' });
    expect(deniedSchemaRead.error).toMatch(/^Unauthorized:/);
    expect(deniedSchemaRead.schema).toBeUndefined();

    const wrong = await connect('claude', file, { token: wrongToken });
    const deniedWrong = await call(wrong, 'list_tags');
    expect(deniedWrong.error).toMatch(/^Unauthorized:/);
    expect(deniedWrong.error).not.toContain(tokenA);
    expect(deniedWrong.error).not.toContain(tokenB);
    expect(deniedWrong.error).not.toContain(wrongToken);

    const revision = nb.getRevision();
    const ops = nb.listOps(500).length;
    const deniedField = await call(missing, 'update_entity_fields', {
      id: 'book-hobbit',
      fields: { status: 'Reading' },
    });
    expect(deniedField.error).toMatch(/^Unauthorized:/);
    const deniedSchemaWrite = await call(missing, 'update_tag_schema', {
      tag: 'book',
      fields: beforeSchema.fields,
    });
    expect(deniedSchemaWrite.error).toMatch(/^Unauthorized:/);
    const deniedCreate = await call(missing, 'create_entity', { tag: 'book', text: 'Unauthorized book' });
    expect(deniedCreate.error).toMatch(/^Unauthorized:/);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listOps(500)).toHaveLength(ops);
    expect(nb.getEntity('book-hobbit')!.fields.status).toBe('Up next');
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.listEntities({ query: 'Unauthorized book' })).toHaveLength(0);

    const right = await connect('claude', file, { token: tokenA });
    expect((await call(right, 'list_tags')).connection.name).toBe('claude');
    expect((await call(right, 'get_tag_schema', { tag: 'book' })).schema).toEqual(nb.getTag('book'));

    // A token for one connection never authenticates another connection.
    const crossed = await connect('codex', file, { token: tokenA });
    expect((await call(crossed, 'list_tags')).error).toMatch(/^Unauthorized:/);
    const codexByFlagAlias = await connect('codex', file, {
      token: tokenB,
      tokenFlag: '--connection-token',
    });
    expect((await call(codexByFlagAlias, 'list_tags')).connection.name).toBe('codex');
    const codexByEnv = await connect('codex', file, { envToken: tokenB });
    expect((await call(codexByEnv, 'list_tags')).connection.name).toBe('codex');
    const codexByWrongEnv = await connect('codex', file, { envToken: tokenA });
    expect((await call(codexByWrongEnv, 'list_tags')).error).toMatch(/^Unauthorized:/);
  });

  it('invalidates an old token immediately on rotation and revoke and works again for an open no-token connection', async () => {
    const first = nb.setConnectionToken('claude').token;
    const oldClient = await connect('claude', file, { token: first });
    expect((await call(oldClient, 'list_tags')).connection.name).toBe('claude');

    const second = nb.setConnectionToken('claude').token;
    expect(second).not.toBe(first);
    const rotated = await call(oldClient, 'list_tags');
    expect(rotated.error).toMatch(/^Unauthorized:/);
    expect(rotated.tags).toBeUndefined();
    const newClient = await connect('claude', file, { token: second });
    expect((await call(newClient, 'list_tags')).connection.name).toBe('claude');
    const staleClient = await connect('claude', file, { token: first });
    expect((await call(staleClient, 'list_tags')).error).toMatch(/^Unauthorized:/);

    nb.clearConnectionToken('claude');
    expect((await call(newClient, 'list_tags')).error).toMatch(/^Unauthorized:/);
    const openClient = await connect('claude');
    expect((await call(openClient, 'list_tags')).connection.name).toBe('claude');

    const third = nb.setConnectionToken('claude').token;
    expect((await call(openClient, 'list_tags')).error).toMatch(/^Unauthorized:/);
    const thirdClient = await connect('claude', file, { token: third });
    expect((await call(thirdClient, 'list_tags')).connection.name).toBe('claude');
    const revision = nb.getRevision();
    expect(revision).toBe(0);
  });

  it('documents token flags and the environment fallback in CLI help without echoing a secret', () => {
    const result = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('--token');
    expect(result.stderr).toContain('--connection-token');
    expect(result.stderr).toContain('ENDPAPER_CONNECTION_TOKEN');
    expect(result.stderr).toContain('local to this device');
  });
});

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

async function connect(connection: string, notebookFile = file) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, '--notebook', notebookFile, '--connection', connection],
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
  it('exposes exactly the six agreed tools', async () => {
    const client = await connect('claude');
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      'list_tags',
      'search_entities',
      'get_entity',
      'create_entity',
      'update_entity_fields',
      'get_recent_changes',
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

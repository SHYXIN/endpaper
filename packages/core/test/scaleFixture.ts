import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Notebook, normalizeTagFields, type TagSchema } from '../src/index.js';

/**
 * Deterministic synthetic notebook used by the P3-06 scale tests and benchmark.
 *
 * Shape: 5 extra pages, 4500 entities (3000 #scale, 100 #weight, 1400 #note).
 * #scale has choice, number, text, date, relation, formula, and rollup fields.
 * Every entity is also a block, so there are about 4510 blocks in total. One
 * #scale row carries a score of 80085, which its formula turns into 160170:
 * a number that exists only in a computed field.
 *
 * Names start with "A-Scale" so the App's getState entity cap (2000, sorted by
 * name) returns only #scale rows. That cap predates P3-06, so the large view
 * check drives a 2000-row #scale view while the core benchmark reads all rows.
 */
export const SCALE_FIXTURE = {
  pages: 5,
  scaleEntities: 3000,
  projectEntities: 100,
  noteEntities: 1400,
  totalEntities: 4500,
  scalePerPage: 600,
  projectsPerPage: 20,
  notesPerPage: 280,
  computedOnlyScore: 80085,
  computedOnlyValue: '160170',
  commonWord: 'Doing',
  missQuery: 'no-such-scale-token-xyzzy-404',
  blockNeedle: 'quartz lanternfish',
  scaleName: (index: number) => `A-Scale Item ${String(index).padStart(4, '0')}`,
  projectName: (index: number) => `Project ${String(index).padStart(3, '0')}`,
  noteName: (index: number) => `Note ${String(index).padStart(4, '0')}`,
  projectId: (index: number) => `scale-project-${String(index).padStart(3, '0')}`,
};

export interface ScaleFixture {
  dir: string;
  filePath: string;
  notebook: Notebook;
  counts: { pages: number; blocks: number; entities: number };
  cleanup: () => void;
}

function isoDay(offset: number): string {
  const date = new Date(Date.UTC(2026, 0, 1));
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/** Normalized field lists for the three fixture tags. */
export function scaleTagSchemas(): Record<'scale' | 'weight' | 'note', TagSchema> {
  const scaleFields = normalizeTagFields([
    { key: 'status', label: 'Status', type: 'choice', options: ['Backlog', 'Doing', 'Done'] },
    { key: 'score', label: 'Score', type: 'number', default: 0 },
    { key: 'owner', label: 'Owner', type: 'text', default: '' },
    { key: 'due', label: 'Due', type: 'date', default: '' },
    { key: 'project', label: 'Project', type: 'relation', targetTag: 'weight' },
    { key: 'doubled', label: 'Doubled', type: 'formula', formula: 'score * 2' },
    {
      key: 'projectWeight',
      label: 'Project weight',
      type: 'rollup',
      rollup: { relationKey: 'project', fieldKey: 'weight', aggregate: 'sum' },
    },
  ]);
  const weightFields = normalizeTagFields([
    { key: 'weight', label: 'Weight', type: 'number', default: 0 },
    { key: 'region', label: 'Region', type: 'text', default: '' },
  ]);
  const noteFields = normalizeTagFields([
    { key: 'source', label: 'Source', type: 'text', default: '' },
    { key: 'priority', label: 'Priority', type: 'rating', default: 0 },
    { key: 'summary', label: 'Summary', type: 'text', default: '' },
  ]);
  return {
    scale: { name: 'scale', icon: 'star', color: 'blue', fields: scaleFields },
    weight: { name: 'weight', icon: 'project', color: 'orange', fields: weightFields },
    note: { name: 'note', icon: 'tag', color: 'gray', fields: noteFields },
  };
}

/**
 * Build a temporary notebook file with the synthetic dataset. Raw SQL inserts
 * inside one transaction keep setup fast; the Notebook reads everything after
 * the transaction commits, exactly like data written by another process.
 */
export function createScaleFixture(): ScaleFixture {
  const dir = mkdtempSync(path.join(tmpdir(), 'endpaper-scale-'));
  const filePath = path.join(dir, 'Notebook.sqlite');
  const notebook = Notebook.open(filePath);
  const raw = new DatabaseSync(filePath);
  raw.exec('PRAGMA busy_timeout = 5000;');

  const schemas = scaleTagSchemas();
  const insertTag = raw.prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)');
  const insertBlock = raw.prepare(
    'INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertEntity = raw.prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)');

  raw.exec('BEGIN');
  try {
    for (const schema of Object.values(schemas)) {
      insertTag.run(schema.name, schema.icon, schema.color, JSON.stringify(schema.fields));
    }
    for (let page = 0; page < SCALE_FIXTURE.pages; page += 1) {
      const pageId = `scale-page-${page + 1}`;
      insertBlock.run(pageId, null, 2 + page, 'page', `Scale Fixture Page ${page + 1}`, null);
      let position = 0;
      if (page === 2) {
        insertBlock.run(
          'scale-block-needle',
          pageId,
          position,
          'paragraph',
          `A marker paragraph with the ${SCALE_FIXTURE.blockNeedle} phrase for block search.`,
          null,
        );
        position += 1;
      }
      for (let local = 0; local < SCALE_FIXTURE.scalePerPage; local += 1) {
        const index = page * SCALE_FIXTURE.scalePerPage + local;
        const id = `scale-item-${String(index).padStart(4, '0')}`;
        const project = index % SCALE_FIXTURE.projectEntities;
        const score = index === 777 ? SCALE_FIXTURE.computedOnlyScore : index % 100;
        const fields = {
          status: ['Backlog', 'Doing', 'Done'][index % 3],
          score,
          owner: `Owner ${String(index % 50).padStart(2, '0')}`,
          due: isoDay(index % 400),
          project: SCALE_FIXTURE.projectId(project),
        };
        insertBlock.run(id, pageId, position, 'bullet', SCALE_FIXTURE.scaleName(index), 'scale');
        insertEntity.run(id, 'scale', JSON.stringify(fields));
        position += 1;
      }
      for (let local = 0; local < SCALE_FIXTURE.projectsPerPage; local += 1) {
        const index = page * SCALE_FIXTURE.projectsPerPage + local;
        const id = SCALE_FIXTURE.projectId(index);
        const fields = { weight: (index % 100) + 1, region: `Region ${index % 5}` };
        insertBlock.run(id, pageId, position, 'bullet', SCALE_FIXTURE.projectName(index), 'weight');
        insertEntity.run(id, 'weight', JSON.stringify(fields));
        position += 1;
      }
      for (let local = 0; local < SCALE_FIXTURE.notesPerPage; local += 1) {
        const index = page * SCALE_FIXTURE.notesPerPage + local;
        const id = `scale-note-${String(index).padStart(4, '0')}`;
        const fields = {
          source: `Source ${String(index % 40).padStart(2, '0')}`,
          priority: index % 6,
          summary: `Loose note ${index} about ${index % 11 === 0 ? 'mosaic tiles' : 'ordinary paper'}`,
        };
        insertBlock.run(id, pageId, position, 'bullet', SCALE_FIXTURE.noteName(index), 'note');
        insertEntity.run(id, 'note', JSON.stringify(fields));
        position += 1;
      }
    }
    raw.exec('COMMIT');
  } catch (error) {
    try {
      raw.exec('ROLLBACK');
    } catch {
      // keep the original error
    }
    throw error;
  }
  const counts = raw
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM blocks) AS blocks,
        (SELECT COUNT(*) FROM entities) AS entities,
        (SELECT COUNT(*) FROM blocks WHERE kind = 'page') AS pages`,
    )
    .get() as { blocks: number; entities: number; pages: number };
  raw.close();

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      notebook.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    filePath,
    notebook,
    counts: { pages: Number(counts.pages), blocks: Number(counts.blocks), entities: Number(counts.entities) },
    cleanup,
  };
}

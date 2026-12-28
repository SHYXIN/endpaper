import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScaleFixture, SCALE_FIXTURE, type ScaleFixture } from '../../../packages/core/test/scaleFixture.js';
import { filterSortTableRows } from '../src/renderer/viewRows';

/**
 * P3-06 view-row budget: the pure table filter/sort that TableView runs before
 * it renders a bounded chunk. This is the 3000-row #scale tag, which is more
 * rows than the App's getState cap (2000) puts in the renderer.
 */
const BUDGET_MS = { filterSort: 600 };

let fixture: ScaleFixture;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

beforeAll(() => {
  fixture = createScaleFixture();
});

afterAll(() => {
  fixture?.cleanup();
});

describe('P3-06 scale: table-style filtered and sorted entity list', () => {
  it('filters and sorts 3000 rows within budget and keeps filter semantics', () => {
    const nb = fixture.notebook;
    const schema = nb.getTag('scale');
    expect(schema).toBeTruthy();
    const rows = nb.listEntities({ tag: 'scale' });
    expect(rows).toHaveLength(SCALE_FIXTURE.scaleEntities);
    const lookup = new Map(nb.listEntities().map((entity) => [entity.id, entity]));
    const collator = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
    const sort = { key: 'score', dir: 'descending' as const };

    const warm = filterSortTableRows(rows, schema!, lookup, 'doing', sort, collator);
    expect(warm.length).toBe(1000);
    expect(warm[0].fields.score).toBe(99);

    const samples = [0, 1, 2].map(() => {
      const start = performance.now();
      const filtered = filterSortTableRows(rows, schema!, lookup, 'doing', sort, collator);
      const elapsed = performance.now() - start;
      expect(filtered.length).toBe(1000);
      expect(filtered[0].id).not.toBe(filtered[filtered.length - 1].id);
      return elapsed;
    });
    const value = median(samples);
    console.log(
      `[p3-06] table filter (case-insensitive status match) + numeric sort over 3000 rows: median ${value.toFixed(
        1,
      )}ms (n=3)`,
    );
    expect(value).toBeLessThan(BUDGET_MS.filterSort);

    const byName = filterSortTableRows(rows, schema!, lookup, '', { key: 'name', dir: 'ascending' }, collator);
    expect(byName).toHaveLength(3000);
    expect(byName[0].name).toBe(SCALE_FIXTURE.scaleName(0));

    // Relation filters match the target name, not the raw id.
    const relation = filterSortTableRows(rows, schema!, lookup, 'Project 007', { key: 'name', dir: 'ascending' }, collator);
    expect(relation.length).toBeGreaterThan(0);
    expect(relation.every((row) => row.fields.project === SCALE_FIXTURE.projectId(7))).toBe(true);

    // Computed values take part in filtering and numeric sorting.
    const computed = filterSortTableRows(rows, schema!, lookup, SCALE_FIXTURE.computedOnlyValue, sort, collator);
    expect(computed.map((row) => row.id)).toEqual(['scale-item-0777']);
  });
});

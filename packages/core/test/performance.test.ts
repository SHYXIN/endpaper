import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScaleFixture, SCALE_FIXTURE, type ScaleFixture } from './scaleFixture.js';

/**
 * P3-06 scale budgets for the core read paths.
 *
 * Baseline was measured before the P3-06 optimisations on the same fixture
 * (Windows 11, Node 24.24, 4500 entities, about 4535 blocks). The numbers are
 * in README "Scale and external changes" and in the benchmark output below.
 * Budgets are deliberately generous: they catch an order-of-magnitude
 * regression on CI machines without pinning this host's timings.
 */
const BUDGET_MS = {
  search: 250,
  searchCold: 1500,
  getState: 1000,
  listEntities: 600,
  getEntity: 250,
  getPage: 250,
};

let fixture: ScaleFixture;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function timed<T>(fn: () => T): { ms: number; value: T } {
  const start = performance.now();
  const value = fn();
  return { ms: performance.now() - start, value };
}

function report(label: string, samples: number[]): number {
  const value = median(samples);
  console.log(
    `[p3-06] ${label}: median ${value.toFixed(1)}ms (min ${Math.min(...samples).toFixed(1)}, max ${Math.max(
      ...samples,
    ).toFixed(1)}, n=${samples.length})`,
  );
  return value;
}

beforeAll(() => {
  fixture = createScaleFixture();
});

afterAll(() => {
  fixture?.cleanup();
});

describe('P3-06 scale: synthetic large notebook', () => {
  it('builds the fixed 5-page, 4500-entity, computed-field dataset', () => {
    const { counts } = fixture;
    expect(counts.pages).toBe(SCALE_FIXTURE.pages + 2); // five fixture pages plus the two seeded pages
    // 4500 fixture entities plus the 8 seeded demo entities.
    expect(counts.entities).toBe(SCALE_FIXTURE.totalEntities + 8);
    expect(counts.blocks).toBeGreaterThanOrEqual(SCALE_FIXTURE.totalEntities + SCALE_FIXTURE.pages);
    expect(counts.blocks).toBeLessThan(5000);
    console.log(`[p3-06] dataset: ${counts.blocks} blocks, ${counts.entities} entities, ${counts.pages} pages`);
    const scale = fixture.notebook.getTag('scale');
    expect(scale?.fields.map((field) => field.key)).toEqual([
      'status',
      'score',
      'owner',
      'due',
      'project',
      'doubled',
      'projectWeight',
    ]);
    const computed = fixture.notebook.getEntity('scale-item-0777');
    expect(computed?.fields.doubled).toBe(SCALE_FIXTURE.computedOnlyScore * 2);
  });

  it('search cold, common hit, miss and repeated query stay within budget', () => {
    const nb = fixture.notebook;
    // Cold: the first query on this connection.
    const cold = timed(() => nb.search('Scale Item'));
    expect(cold.value.length).toBe(20);
    report('search cold (corpus build + common hit)', [cold.ms]);
    expect(cold.ms).toBeLessThan(BUDGET_MS.searchCold);

    // Three different common substrings, each a fresh query on a warm corpus.
    const common = ['Doing', 'Backlog', 'Done'].map((query) => {
      const sample = timed(() => nb.search(query));
      expect(sample.value.length).toBe(20);
      return sample.ms;
    });
    const commonMedian = report('search common hit (warm, uncached query)', common);
    expect(commonMedian).toBeLessThan(BUDGET_MS.search);

    // Distinct nonsense queries so each one is a fresh miss on a warm corpus.
    const misses = [1, 2, 3].map((index) => {
      const sample = timed(() => nb.search(`${SCALE_FIXTURE.missQuery}-${index}`));
      expect(sample.value).toEqual([]);
      return sample.ms;
    });
    const missMedian = report('search miss (warm, uncached query)', misses);
    expect(missMedian).toBeLessThan(BUDGET_MS.search);

    // Repeating the same query must hit the result cache.
    const repeated: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      const sample = timed(() => nb.search('Backlog'));
      expect(sample.value.length).toBe(20);
      repeated.push(sample.ms);
    }
    const repeatedMedian = report('search repeated query', repeated);
    expect(repeatedMedian).toBeLessThan(BUDGET_MS.search);

    const computed = nb.search(SCALE_FIXTURE.computedOnlyValue, 50);
    expect(computed.some((hit) => hit.kind === 'entity' && hit.id === 'scale-item-0777')).toBe(true);

    // Trimming, limit clamping, and page-before-entity-before-block order still hold.
    expect(nb.search('  ')).toEqual([]);
    expect(nb.search('Scale Item', 1)).toHaveLength(1);
    expect(nb.search('Scale Item', 999)).toHaveLength(50);
    expect(nb.search('Scale Fixture Page 3').map((hit) => hit.kind)[0]).toBe('page');
  });

  it('getState, listEntities, getEntity and getPage stay within budget', () => {
    const nb = fixture.notebook;
    const warm = nb.getState();
    expect(warm.entities.length).toBe(2000);

    const states = [0, 1, 2].map(() => {
      const sample = timed(() => nb.getState());
      expect(sample.value.entities).toHaveLength(2000);
      expect(sample.value.tags.length).toBeGreaterThanOrEqual(5);
      return sample.ms;
    });
    const stateMedian = report('getState (4500 entities in file, 2000 returned)', states);
    expect(stateMedian).toBeLessThan(BUDGET_MS.getState);

    const lists = [0, 1, 2].map(() => {
      const sample = timed(() => nb.listEntities());
      expect(sample.value).toHaveLength(SCALE_FIXTURE.totalEntities + 8);
      return sample.ms;
    });
    const listMedian = report('listEntities (all 4500, derived fields)', lists);
    expect(listMedian).toBeLessThan(BUDGET_MS.listEntities);

    const byTag = [0, 1, 2].map(() => {
      const sample = timed(() => nb.listEntities({ tag: 'scale' }));
      expect(sample.value).toHaveLength(SCALE_FIXTURE.scaleEntities);
      return sample.ms;
    });
    const byTagMedian = report('listEntities({ tag: "scale" })', byTag);
    expect(byTagMedian).toBeLessThan(BUDGET_MS.listEntities);

    const entities = [0, 1, 2].map(() => {
      const sample = timed(() => nb.getEntity('scale-item-0777'));
      expect(sample.value?.fields.doubled).toBe(SCALE_FIXTURE.computedOnlyScore * 2);
      expect(sample.value?.fields.projectWeight).toBe(78);
      return sample.ms;
    });
    const entityMedian = report('getEntity (computed fields for one row)', entities);
    expect(entityMedian).toBeLessThan(BUDGET_MS.getEntity);

    const pages = [0, 1, 2].map(() => {
      const sample = timed(() => nb.getPage('scale-page-1'));
      expect(sample.value.blocks.length).toBeGreaterThanOrEqual(SCALE_FIXTURE.scalePerPage);
      return sample.ms;
    });
    const pageMedian = report('getPage (900-block page in a 4500-entity file)', pages);
    expect(pageMedian).toBeLessThan(BUDGET_MS.getPage);

    const links = [0, 1].map(() => {
      const sample = timed(() => nb.getPageLinks('scale-page-1'));
      expect(sample.value.backlinks.length).toBe(0);
      return sample.ms;
    });
    report('getPageLinks (full-text backlink scan)', links);
  });
});

import { describe, expect, it } from 'vitest';
import {
  legacySavedViewsForPath,
  stripLegacySavedViewsEntry,
} from '../src/shared/savedViewsMigration';

describe('legacy saved-view profile migration', () => {
  const main = '/notebooks/Main.sqlite';
  const other = '/notebooks/Other.sqlite';
  const record = { id: 'legacy-one', name: 'Legacy view' };

  it('reads only the requested notebook path and keeps invalid records for core to skip', () => {
    const raw = JSON.stringify({
      [main]: [record, null, { id: 'bad-name', name: 42 }],
      [other]: [{ id: 'other-one' }],
    });
    expect(legacySavedViewsForPath(raw, main)).toEqual([record, null, { id: 'bad-name', name: 42 }]);
    expect(legacySavedViewsForPath(JSON.stringify({ [other]: [{ id: 'other-one' }] }), main)).toBeNull();
    expect(legacySavedViewsForPath(JSON.stringify({ [main]: 'not-an-array' }), main)).toEqual([]);
    expect(legacySavedViewsForPath(null, main)).toBeNull();
    expect(legacySavedViewsForPath('{not valid json', main)).toBeNull();
    expect(legacySavedViewsForPath(JSON.stringify([record]), main)).toBeNull();
  });

  it('strips only the migrated path, preserves other notebook entries, and is repeatable', () => {
    const raw = JSON.stringify({
      [main]: [record],
      [other]: [{ id: 'other-one' }],
      untouched: 'value',
    });
    const afterMain = stripLegacySavedViewsEntry(raw, main);
    expect(typeof afterMain).toBe('string');
    const parsed = JSON.parse(afterMain!) as Record<string, unknown>;
    expect(parsed).toEqual({
      [other]: [{ id: 'other-one' }],
      untouched: 'value',
    });
    expect(parsed).not.toHaveProperty(main);

    const afterOther = stripLegacySavedViewsEntry(afterMain!, other);
    expect(JSON.parse(afterOther!)).toEqual({ untouched: 'value' });
    expect(stripLegacySavedViewsEntry(JSON.stringify({ [main]: [record] }), main)).toBeNull();
    expect(stripLegacySavedViewsEntry(afterOther!, other)).toBeUndefined();
    expect(stripLegacySavedViewsEntry('{not valid json', main)).toBeUndefined();
    expect(stripLegacySavedViewsEntry(JSON.stringify([record]), main)).toBeUndefined();
    expect(stripLegacySavedViewsEntry(null, main)).toBeNull();
  });

  it('handles a __proto__ notebook path as an own key without polluting Object.prototype', () => {
    const raw = JSON.stringify({ ['__proto__']: [record], [other]: [{ id: 'other-one' }] });
    expect(legacySavedViewsForPath(raw, '__proto__')).toEqual([record]);
    const stripped = JSON.parse(stripLegacySavedViewsEntry(raw, '__proto__')!) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(stripped, '__proto__')).toBe(false);
    expect(stripped).toEqual({ [other]: [{ id: 'other-one' }] });
    expect(({} as Record<string, unknown>).id).toBeUndefined();
  });
});

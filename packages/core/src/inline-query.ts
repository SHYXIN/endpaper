import type { EntityRecord, InlineQuerySpec, TagSchema } from './types.js';

export const INLINE_QUERY_DEFAULT_LIMIT = 10;
export const INLINE_QUERY_MAX_LIMIT = 50;

function clampLimit(value: number): number {
  return Math.min(INLINE_QUERY_MAX_LIMIT, Math.max(1, Math.floor(value)));
}

function compareText(a: string, b: string): number {
  const primary = a.localeCompare(b, undefined, { sensitivity: 'base' });
  if (primary !== 0) return primary;
  return a.localeCompare(b);
}

/**
 * Parse the JSON stored in a query block. Missing optional fields get the
 * documented defaults, and the limit is clamped to 1..50. Invalid JSON or a
 * value of the wrong shape returns null.
 */
export function parseInlineQuery(text: string): InlineQuerySpec | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (raw.version !== 1) return null;
  if (typeof raw.tag !== 'string' || raw.tag.trim() === '') return null;
  const filter = raw.filter === undefined ? '' : raw.filter;
  if (typeof filter !== 'string') return null;
  const sort = raw.sort === undefined ? 'name' : raw.sort;
  if (typeof sort !== 'string' || sort.trim() === '') return null;
  const direction = raw.direction === undefined ? 'asc' : raw.direction;
  if (direction !== 'asc' && direction !== 'desc') return null;
  const rawLimit = raw.limit === undefined ? INLINE_QUERY_DEFAULT_LIMIT : raw.limit;
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit)) return null;
  return {
    version: 1,
    tag: raw.tag,
    filter,
    sort,
    direction,
    limit: clampLimit(rawLimit),
  };
}

/**
 * Run a parsed inline query over entities without mutating either input array.
 * The tag must match exactly. The filter is a case-insensitive substring over
 * the entity name and field values. Sorting uses the name or a schema field
 * key; number and rating fields compare numerically. Empty values sort last
 * in both directions. An unknown sort key falls back to sorting by name.
 */
export function runInlineQuery(spec: InlineQuerySpec, entities: EntityRecord[], tags: TagSchema[]): EntityRecord[] {
  const schema = tags.find((tag) => tag.name === spec.tag);
  const sortDef = spec.sort === 'name' ? undefined : schema?.fields.find((field) => field.key === spec.sort);
  const byName = spec.sort === 'name' || !sortDef;
  const numeric =
    !byName &&
    (sortDef?.type === 'number' ||
      sortDef?.type === 'rating' ||
      sortDef?.type === 'formula' ||
      sortDef?.type === 'rollup');
  const needle = spec.filter.toLowerCase();

  const scoped = entities.filter((entity) => {
    if (entity.tag !== spec.tag) return false;
    if (!needle) return true;
    if (entity.name.toLowerCase().includes(needle)) return true;
    return Object.values(entity.fields).some(
      (value) => value !== null && value !== undefined && String(value).toLowerCase().includes(needle),
    );
  });

  const valueOf = (entity: EntityRecord): unknown => (byName ? entity.name : entity.fields[spec.sort]);
  const isEmpty = (entity: EntityRecord): boolean => {
    const value = valueOf(entity);
    if (value === null || value === undefined) return true;
    if (numeric) return value === '' || !Number.isFinite(Number(value));
    return String(value).trim() === '';
  };
  const compareNames = (a: EntityRecord, b: EntityRecord): number => compareText(a.name, b.name) || a.id.localeCompare(b.id);
  const sign = spec.direction === 'desc' ? -1 : 1;

  const nonEmpty = scoped.filter((entity) => !isEmpty(entity));
  const empty = scoped.filter((entity) => isEmpty(entity));
  nonEmpty.sort((a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    const delta = numeric ? Number(left) - Number(right) : compareText(String(left), String(right));
    if (delta !== 0) return delta * sign;
    return compareNames(a, b);
  });
  empty.sort(compareNames);

  const requestedLimit = Number(spec.limit);
  const limit = Number.isFinite(requestedLimit) ? clampLimit(requestedLimit) : INLINE_QUERY_DEFAULT_LIMIT;
  return [...nonEmpty, ...empty].slice(0, limit);
}

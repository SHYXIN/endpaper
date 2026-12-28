import type { EntityRecord, TagSchema } from '@endpaper/core';
import { isNumericFieldType } from './computedDisplay';

export interface TableSort {
  key: string;
  dir: 'ascending' | 'descending';
}

/**
 * Table filter and sort over the full entity list of one tag.
 *
 * The filter is a case-insensitive literal substring over the name and every
 * field value; relation ids match the target entity's name. Sorting matches
 * the column rules in TableView: numeric fields compare as numbers, relation
 * columns compare by target name, everything else compares with the locale
 * collator. Returns a new array and never mutates the input.
 */
export function filterSortTableRows(
  entities: EntityRecord[],
  schema: TagSchema,
  entityLookup: Map<string, EntityRecord>,
  filter: string,
  sort: TableSort,
  collator: Intl.Collator,
): EntityRecord[] {
  const needle = filter.trim().toLowerCase();
  let rows = entities;
  if (needle) {
    rows = rows.filter((entity) => {
      if (entity.name.toLowerCase().includes(needle)) return true;
      return Object.entries(entity.fields).some(([key, value]) => {
        if (value === null || value === undefined) return false;
        const def = schema.fields.find((field) => field.key === key);
        const text =
          def?.type === 'relation' && typeof value === 'string' && value
            ? (entityLookup.get(value)?.name ?? value)
            : String(value);
        return text.toLowerCase().includes(needle);
      });
    });
  }
  const factor = sort.dir === 'ascending' ? 1 : -1;
  const valueOf = (entity: EntityRecord) => {
    if (sort.key === 'name') return entity.name;
    const def = schema.fields.find((f) => f.key === sort.key);
    const raw = entity.fields[sort.key];
    if (isNumericFieldType(def?.type)) return Number(raw) || 0;
    if (def?.type === 'relation') {
      return typeof raw === 'string' && raw ? (entityLookup.get(raw)?.name ?? '') : '';
    }
    return String(raw ?? '');
  };
  const numeric =
    sort.key !== 'name' &&
    isNumericFieldType(schema.fields.find((f) => f.key === sort.key)?.type);
  return [...rows].sort((a, b) => {
    const av = valueOf(a);
    const bv = valueOf(b);
    if (numeric) return factor * (Number(av) - Number(bv));
    return factor * collator.compare(String(av), String(bv));
  });
}

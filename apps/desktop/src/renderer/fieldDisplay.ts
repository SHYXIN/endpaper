import type { EntityRecord, FieldDef } from '@endpaper/core';
import { formatComputedValue, isComputedType } from './computedDisplay';

export function ratingStars(value: unknown): string {
  const count = Math.max(0, Math.min(5, Math.trunc(Number(value) || 0)));
  return '★'.repeat(count) + '☆'.repeat(5 - count);
}

export interface FieldDisplayLabels {
  missing: string;
  yes: string;
  no: string;
}

/** Format one source or derived table/board value as readable single-line text. */
export function fieldDisplayValue(
  def: FieldDef,
  raw: unknown,
  entityLookup: Map<string, EntityRecord>,
  labels: FieldDisplayLabels,
): string {
  if (isComputedType(def.type)) return formatComputedValue(raw);
  if (def.type === 'relation') {
    if (typeof raw !== 'string' || raw === '') return '—';
    return entityLookup.get(raw)?.name ?? labels.missing;
  }
  if (raw === null || raw === undefined || raw === '') return '—';
  if (def.type === 'rating') return ratingStars(raw);
  if (def.type === 'checkbox') {
    if (raw === true) return labels.yes;
    if (raw === false) return labels.no;
    return '—';
  }
  return String(raw);
}

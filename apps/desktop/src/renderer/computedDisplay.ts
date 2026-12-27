export function isComputedType(type: unknown): boolean {
  return type === 'formula' || type === 'rollup';
}

export function isNumericFieldType(type: unknown): boolean {
  return type === 'number' || type === 'rating' || isComputedType(type);
}

export function formatComputedValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—';
    return String(value);
  }
  return String(value);
}

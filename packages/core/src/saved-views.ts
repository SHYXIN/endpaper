import { normalizeTagName } from './schema.js';
import type { SavedView, SavedViewInput } from './types.js';

export const SAVED_VIEW_NAME_MAX_LENGTH = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeColumns(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('Saved view columns must be an array of non-empty strings');
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('Saved view columns must be an array of non-empty strings');
    }
    const key = item.trim();
    if (!keys.includes(key)) keys.push(key);
  }
  return ['name', ...keys.filter((key) => key !== 'name')];
}

/**
 * Validate raw JSON or IPC input for one saved-view draft. The returned value
 * is normalized: tag lowercase without #, name trimmed, columns trimmed and
 * de-duplicated with Name first. Id and createdAt are never accepted here;
 * core assigns them for new views or preserves them for imports and sync.
 */
export function validateSavedViewInput(raw: unknown): SavedViewInput {
  if (!isRecord(raw)) throw new Error('Invalid saved view.');
  if (typeof raw.tag !== 'string') throw new Error('Saved view tag is required');
  const tag = normalizeTagName(raw.tag);
  if (typeof raw.name !== 'string') throw new Error('Saved view name is required');
  const name = raw.name.trim();
  if (!name) throw new Error('Saved view name is required');
  if (name.length > SAVED_VIEW_NAME_MAX_LENGTH) {
    throw new Error(`Saved view name is too long (max ${SAVED_VIEW_NAME_MAX_LENGTH} characters)`);
  }
  if (raw.kind !== 'table' && raw.kind !== 'board') {
    throw new Error('Saved view kind must be table or board');
  }
  if (typeof raw.filter !== 'string') throw new Error('Saved view filter must be a string');
  if (typeof raw.sortField !== 'string' || !raw.sortField.trim()) {
    throw new Error('Saved view sort field is required');
  }
  if (raw.sortDirection !== 'asc' && raw.sortDirection !== 'desc') {
    throw new Error('Saved view sort direction must be asc or desc');
  }
  return {
    tag,
    name,
    kind: raw.kind,
    filter: raw.filter,
    sortField: raw.sortField.trim(),
    sortDirection: raw.sortDirection,
    columns: normalizeColumns(raw.columns),
  };
}

/**
 * Parse a stored, exported, synced, or legacy saved-view record. Invalid
 * records return null so callers can skip them without losing valid views.
 */
export function parseSavedView(raw: unknown): SavedView | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.createdAt !== 'string' || !raw.createdAt.trim()) return null;
  if (Number.isNaN(Date.parse(raw.createdAt))) return null;
  try {
    return {
      ...validateSavedViewInput(raw),
      id: raw.id,
      createdAt: raw.createdAt,
    };
  } catch {
    return null;
  }
}

/**
 * Pure helpers for the one-time legacy profile migration. This module never
 * touches window.localStorage itself. The renderer reads the store and calls
 * core.importSavedViews; after core accepts the records it removes only this
 * notebook path's entry.
 */
export const LEGACY_SAVED_VIEWS_STORAGE_KEY = 'endpaper.savedViews';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStore(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Return the raw legacy view array for one notebook path, or null when the
 * store is malformed or has no entry for that path. Individual records stay
 * unvalidated here; core skips invalid records and missing tags.
 */
export function legacySavedViewsForPath(raw: string | null, notebookPath: string): unknown[] | null {
  const store = parseStore(raw);
  if (!store || !Object.prototype.hasOwnProperty.call(store, notebookPath)) return null;
  const value = store[notebookPath];
  return Array.isArray(value) ? value : [];
}

/**
 * Remove only one notebook path's entry from the legacy store. Returns the
 * remaining serialized store, null when nothing remains, or undefined when
 * the raw value is not a valid store (leave it alone).
 */
export function stripLegacySavedViewsEntry(
  raw: string | null,
  notebookPath: string,
): string | null | undefined {
  if (raw === null) return null;
  const store = parseStore(raw);
  if (!store || !Object.prototype.hasOwnProperty.call(store, notebookPath)) return undefined;
  const remaining = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(store)) {
    if (key === notebookPath) continue;
    remaining[key] = store[key];
  }
  return Object.keys(remaining).length > 0 ? JSON.stringify(remaining) : null;
}

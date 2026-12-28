import type { FieldDef, SavedView, SavedViewKind } from '@endpaper/core';

export { SAVED_VIEW_NAME_MAX_LENGTH } from '@endpaper/core';
export type { SavedView, SavedViewKind } from '@endpaper/core';
export { LEGACY_SAVED_VIEWS_STORAGE_KEY as SAVED_VIEWS_STORAGE_KEY } from '../shared/savedViewsMigration';

export interface SavedViewSnapshot {
  filter: string;
  sortField: string;
  sortDirection: 'asc' | 'desc';
  columns: string[];
}

/** The local form draft captured by SavedViewsBar before tag, kind, and core ids are added. */
export interface SavedViewDraft extends SavedViewSnapshot {
  name: string;
}

export function resolveSavedView(
  view: SavedView,
  fields: readonly Pick<FieldDef, 'key'>[],
): SavedViewSnapshot {
  const requested = new Set(view.columns);
  const columns = [
    'name',
    ...Array.from(new Set(fields.map((field) => field.key))).filter((key) => key !== 'name' && requested.has(key)),
  ];
  const sortField = view.sortField === 'name' || columns.includes(view.sortField) ? view.sortField : 'name';
  return {
    filter: view.filter,
    sortField,
    sortDirection: sortField === view.sortField ? view.sortDirection : 'asc',
    columns,
  };
}

export function savedViewMatchesSnapshot(
  view: SavedView,
  snapshot: SavedViewSnapshot,
  fields: readonly Pick<FieldDef, 'key'>[],
): boolean {
  const resolved = resolveSavedView(view, fields);
  if (
    resolved.filter !== snapshot.filter ||
    resolved.sortField !== snapshot.sortField ||
    resolved.sortDirection !== snapshot.sortDirection ||
    resolved.columns.length !== snapshot.columns.length
  ) {
    return false;
  }
  const current = new Set(snapshot.columns);
  return resolved.columns.every((key) => current.has(key));
}

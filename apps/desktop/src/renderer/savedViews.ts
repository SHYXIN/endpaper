import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FieldDef } from '@endpaper/core';

export type SavedViewKind = 'table' | 'board';

export interface SavedView {
  id: string;
  tag: string;
  name: string;
  kind: SavedViewKind;
  filter: string;
  sortField: string;
  sortDirection: 'asc' | 'desc';
  columns: string[];
  createdAt: string;
}

export interface SavedViewSnapshot {
  filter: string;
  sortField: string;
  sortDirection: 'asc' | 'desc';
  columns: string[];
}

export interface SavedViewDraft extends SavedViewSnapshot {
  name: string;
}

export const SAVED_VIEWS_STORAGE_KEY = 'endpaper.savedViews';
export const SAVED_VIEW_NAME_MAX_LENGTH = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeColumns(columns: readonly string[]): string[] {
  return ['name', ...Array.from(new Set(columns.filter((key) => key !== 'name')))];
}

function parseSavedView(value: unknown): SavedView | null {
  if (!isRecord(value)) return null;
  const { id, tag, name, kind, filter, sortField, sortDirection, columns, createdAt } = value;
  if (typeof id !== 'string' || !id.trim()) return null;
  if (typeof tag !== 'string' || !tag.trim()) return null;
  if (typeof name !== 'string') return null;
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > SAVED_VIEW_NAME_MAX_LENGTH) return null;
  if (kind !== 'table' && kind !== 'board') return null;
  if (typeof filter !== 'string') return null;
  if (typeof sortField !== 'string' || !sortField.trim()) return null;
  if (sortDirection !== 'asc' && sortDirection !== 'desc') return null;
  if (!Array.isArray(columns) || !columns.every((key) => typeof key === 'string' && key.trim())) return null;
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) return null;
  return {
    id,
    tag,
    name: trimmedName,
    kind,
    filter,
    sortField,
    sortDirection,
    columns: normalizeColumns(columns),
    createdAt,
  };
}

function parseStore(raw: string | null): Record<string, SavedView[]> {
  const empty = Object.create(null) as Record<string, SavedView[]>;
  if (!raw) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!isRecord(parsed)) return empty;
  const store = Object.create(null) as Record<string, SavedView[]>;
  for (const [notebookPath, value] of Object.entries(parsed)) {
    if (!Array.isArray(value)) continue;
    const seenIds = new Set<string>();
    const views: SavedView[] = [];
    for (const item of value) {
      const view = parseSavedView(item);
      if (!view || seenIds.has(view.id)) continue;
      seenIds.add(view.id);
      views.push(view);
    }
    if (views.length > 0) store[notebookPath] = views;
  }
  return store;
}

function getStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function loadSavedViews(notebookPath: string): SavedView[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    return parseStore(storage.getItem(SAVED_VIEWS_STORAGE_KEY))[notebookPath] ?? [];
  } catch {
    return [];
  }
}

function mutateSavedViews(notebookPath: string, mutate: (views: SavedView[]) => SavedView[]): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    const store = parseStore(storage.getItem(SAVED_VIEWS_STORAGE_KEY));
    const views = store[notebookPath] ?? [];
    const next = mutate(views);
    if (next.length === views.length && next.every((view, index) => view === views[index])) return true;
    if (next.length > 0) store[notebookPath] = next;
    else delete store[notebookPath];
    storage.setItem(SAVED_VIEWS_STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

export function renameSavedViewsForTag(notebookPath: string, oldName: string, newName: string): boolean {
  return mutateSavedViews(notebookPath, (views) =>
    views.map((view) => (view.tag === oldName ? { ...view, tag: newName } : view)),
  );
}

export function removeSavedViewsForTag(notebookPath: string, tag: string): boolean {
  return mutateSavedViews(notebookPath, (views) => views.filter((view) => view.tag !== tag));
}

function writeSavedViews(notebookPath: string, views: SavedView[]): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    const store = parseStore(storage.getItem(SAVED_VIEWS_STORAGE_KEY));
    if (views.length > 0) store[notebookPath] = views;
    else delete store[notebookPath];
    storage.setItem(SAVED_VIEWS_STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

function newSavedViewId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // Fall through to the timestamp-based id.
  }
  return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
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

export interface SavedViewsState {
  views: SavedView[];
  createSavedView: (draft: SavedViewDraft) => SavedView | null;
  removeSavedView: (id: string) => boolean;
}

export function useSavedViews(notebookPath: string, tag: string, kind: SavedViewKind): SavedViewsState {
  const [allViews, setAllViews] = useState<SavedView[]>(() => loadSavedViews(notebookPath));

  useEffect(() => {
    setAllViews(loadSavedViews(notebookPath));
  }, [notebookPath]);

  const views = useMemo(
    () => allViews.filter((view) => view.tag === tag && view.kind === kind),
    [allViews, tag, kind],
  );

  const createSavedView = useCallback(
    (draft: SavedViewDraft): SavedView | null => {
      const name = draft.name.trim();
      if (!name || name.length > SAVED_VIEW_NAME_MAX_LENGTH) return null;
      const stored = loadSavedViews(notebookPath);
      const view: SavedView = {
        id: newSavedViewId(),
        tag,
        name,
        kind,
        filter: draft.filter,
        sortField: draft.sortField || 'name',
        sortDirection: draft.sortDirection === 'desc' ? 'desc' : 'asc',
        columns: normalizeColumns(draft.columns),
        createdAt: new Date().toISOString(),
      };
      const next = [...stored, view];
      if (!writeSavedViews(notebookPath, next)) return null;
      setAllViews(next);
      return view;
    },
    [notebookPath, tag, kind],
  );

  const removeSavedView = useCallback(
    (id: string): boolean => {
      const stored = loadSavedViews(notebookPath);
      const next = stored.filter((view) => view.id !== id);
      if (next.length === stored.length) return true;
      if (!writeSavedViews(notebookPath, next)) return false;
      setAllViews(next);
      return true;
    },
    [notebookPath],
  );

  return { views, createSavedView, removeSavedView };
}

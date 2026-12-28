import type { PageSnapshot, PageSnapshotBlock, StoredTrashEntry } from './types.js';

type Plain = Record<string, unknown>;

function isPlainObject(value: unknown): value is Plain {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item));
  if (!isPlainObject(value)) return value;
  const sorted: Plain = {};
  for (const key of Object.keys(value).sort()) sorted[key] = canonicalValue(value[key]);
  return sorted;
}

/** Canonical JSON for a trash snapshot: object keys sorted at every depth. */
export function canonicalTrashSnapshot(snapshot: PageSnapshot): string {
  return JSON.stringify(canonicalValue(snapshot));
}

function normalizeParentId(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

function normalizeFields(raw: unknown, strict: boolean): { ok: boolean; fields?: Record<string, unknown> } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!isPlainObject(raw)) return { ok: !strict };
  return { ok: true, fields: canonicalValue(raw) as Record<string, unknown> };
}

function normalizePosition(raw: unknown, strict: boolean): { ok: boolean; position: number } {
  if (raw === undefined || raw === null) return { ok: true, position: 0 };
  if (strict && typeof raw !== 'number') return { ok: false, position: 0 };
  const value = Number(raw);
  if (!Number.isFinite(value)) return { ok: false, position: 0 };
  if (strict && !Number.isInteger(value)) return { ok: false, position: 0 };
  return { ok: true, position: Math.floor(value) };
}

function normalizeText(raw: unknown): { ok: boolean; text: string } {
  if (typeof raw === 'string') return { ok: true, text: raw };
  if (raw === undefined) return { ok: true, text: '' };
  return { ok: false, text: '' };
}

function normalizeTag(raw: unknown, strict: boolean): { ok: boolean; tag: string | null } {
  if (raw === undefined || raw === null) return { ok: true, tag: null };
  if (typeof raw === 'string') return { ok: true, tag: raw };
  return { ok: !strict, tag: null };
}

function normalizeBlock(raw: unknown, strict: boolean, kindFallback: string): (PageSnapshotBlock & { id: string }) | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.trim() === '') return null;
  const position = normalizePosition(raw.position, strict);
  if (!position.ok) return null;
  const kind = typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : kindFallback;
  if (strict && typeof raw.kind !== 'string') return null;
  const text = normalizeText(raw.text);
  if (!text.ok) return null;
  const tag = normalizeTag(raw.tag, strict);
  if (!tag.ok) return null;
  const fields = normalizeFields(raw.fields, strict);
  if (!fields.ok) return null;
  return {
    id: raw.id,
    parentId: normalizeParentId(raw.parentId),
    position: position.position,
    kind,
    text: text.text,
    tag: tag.tag,
    ...(fields.fields !== undefined ? { fields: fields.fields } : {}),
  };
}

function normalizeSnapshot(raw: unknown, pageId: string, strict: boolean): PageSnapshot | null {
  if (!isPlainObject(raw)) return null;
  if (!isPlainObject(raw.page)) return null;
  if (!Array.isArray(raw.blocks)) return null;
  const page = normalizeBlock({ ...raw.page, id: pageId, kind: raw.page.kind ?? 'page' }, strict, 'page');
  if (!page) return null;
  const blocks: Array<PageSnapshotBlock & { id: string }> = [];
  const seen = new Set<string>([pageId]);
  for (const candidate of raw.blocks) {
    const block = normalizeBlock(candidate, strict, 'paragraph');
    if (!block || seen.has(block.id)) return null;
    // A content block attached to a page always has a parent; top-level
    // legacy blocks may predate parentId and belong to the page itself.
    if (block.parentId === null) block.parentId = pageId;
    seen.add(block.id);
    blocks.push(block);
  }
  return {
    parentId: normalizeParentId(raw.parentId),
    page: {
      id: page.id,
      parentId: page.parentId,
      position: page.position,
      kind: page.kind,
      text: page.text,
      tag: page.tag,
      ...(page.fields !== undefined ? { fields: page.fields } : {}),
    },
    blocks,
  };
}

/**
 * Normalize one stored trash entry. Strict import rejects malformed values;
 * legacy migration also defaults omitted parent ids, positions and block
 * metadata so old local records stay readable.
 */
export function normalizeTrashEntry(raw: unknown, options: { strict?: boolean } = {}): StoredTrashEntry | null {
  const strict = Boolean(options.strict);
  if (!isPlainObject(raw)) return null;
  const pageId = raw.pageId;
  const title = raw.title;
  const deletedAt = raw.deletedAt;
  if (typeof pageId !== 'string' || pageId.trim() === '') return null;
  if (typeof title !== 'string' || typeof deletedAt !== 'string') return null;
  const snapshot = normalizeSnapshot(raw.snapshot, pageId, strict);
  if (!snapshot) return null;
  return { pageId, title, deletedAt, snapshot };
}

/** Newest deletion first, then page id for a total deterministic order. */
export function compareTrashEntries(a: StoredTrashEntry, b: StoredTrashEntry): number {
  if (a.deletedAt !== b.deletedAt) return a.deletedAt < b.deletedAt ? 1 : -1;
  if (a.pageId === b.pageId) return 0;
  return a.pageId < b.pageId ? -1 : 1;
}

export function sortTrashEntries(entries: readonly StoredTrashEntry[]): StoredTrashEntry[] {
  return [...entries].sort(compareTrashEntries);
}

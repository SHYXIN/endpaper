import type {
  Comment,
  ConnectionRecord,
  MergeConflictChoice,
  MergeConflictDetail,
  SavedView,
  StoredTrashEntry,
  SyncSnapshotBlob,
  SyncSnapshotBlock,
  SyncSnapshotData,
  SyncSnapshotOp,
  SyncSnapshotPage,
  TagSchema,
} from './types.js';
import { compareTrashEntries, normalizeTrashEntry } from './trash.js';

export type SnapshotMergeResult =
  | { ok: true; snapshot: SyncSnapshotData; mergedDetails: string[] }
  | { ok: false; conflicts: string[]; details: MergeConflictDetail[] };

export interface MergeSnapshotOptions {
  /** Chosen side for each conflict id. Missing or invalid choices leave the conflict unresolved. */
  resolutions?: Record<string, MergeConflictChoice>;
}

type Plain = Record<string, unknown>;

const MAX_PREVIEW = 240;

const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

function clip(value: string, max = MAX_PREVIEW): string {
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

/** Small, JSON-safe value kept for a conflict preview. Long text and objects are clipped. */
function previewValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return clip(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : clip(text);
  } catch {
    return clip(String(value));
  }
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'missing';
  if (typeof value === 'string') return value === '' ? 'empty' : `"${clip(value, 80)}"`;
  if (value === null) return 'null';
  const preview = previewValue(value);
  return typeof preview === 'string' ? preview : String(preview);
}

interface MergeState {
  conflicts: string[];
  details: MergeConflictDetail[];
  resolutions: Record<string, MergeConflictChoice>;
  seen: Set<string>;
}

interface MergeScope {
  /** Conflict id prefix, for example `entity:book-hobbit`. */
  idPrefix: string;
  /** Readable label for conflict cards. */
  label: string;
  /** Existing machine-readable conflict prefix, for example `entity book-hobbit`. */
  message: string;
}

/**
 * Record an unresolved conflict, or return the valid chosen side. Resolved
 * conflicts are not included in the failure payload. An invalid or missing
 * choice always keeps the conflict unresolved.
 */
function resolveConflict(state: MergeState, message: string, detail: MergeConflictDetail): MergeConflictChoice | null {
  const chosen = state.resolutions[detail.id];
  if ((chosen === 'local' || chosen === 'remote') && detail.choices.includes(chosen)) return chosen;
  state.conflicts.push(message);
  if (!state.seen.has(detail.id)) {
    state.seen.add(detail.id);
    state.details.push(detail);
  }
  return null;
}

function mergeFields(base: Plain, local: Plain, remote: Plain, scope: MergeScope, state: MergeState): Plain {
  const out: Plain = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    const b = base[key];
    const l = local[key];
    const r = remote[key];
    const localChanged = !eq(l, b);
    const remoteChanged = !eq(r, b);
    let value: unknown;
    if (!localChanged) value = r;
    else if (!remoteChanged) value = l;
    else if (eq(l, r)) value = l;
    else {
      const choice = resolveConflict(state, `${scope.message}.${key}`, {
        id: `${scope.idPrefix}.${key}`,
        kind: 'same-field',
        summary: `${scope.label}: ${key} differs (local ${formatValue(l)}, remote ${formatValue(r)})`,
        label: scope.label,
        field: key,
        localValue: previewValue(l),
        remoteValue: previewValue(r),
        choices: ['local', 'remote'],
      });
      value = choice === 'local' ? l : r;
    }
    if (value !== undefined) out[key] = clone(value);
  }
  return out;
}

function mergeRecord<T>(base: T, local: T, remote: T, scope: MergeScope, state: MergeState): T {
  return mergeFields(base as unknown as Plain, local as unknown as Plain, remote as unknown as Plain, scope, state) as unknown as T;
}

interface ByKeyConfig<T> {
  kind: string;
  keyOf: (item: T) => string;
  /** Readable label for a conflict card. */
  label: (item: T | undefined, key: string) => string;
  /** Short preview of an existing item for delete-versus-edit conflicts. */
  preview: (item: T) => unknown;
  mergeItem: (baseItem: T, localItem: T, remoteItem: T, key: string, state: MergeState) => T | null;
}

function mergeByKey<T>(base: T[], local: T[], remote: T[], config: ByKeyConfig<T>, state: MergeState): T[] {
  const baseMap = new Map(base.map((item) => [config.keyOf(item), item]));
  const localMap = new Map(local.map((item) => [config.keyOf(item), item]));
  const remoteMap = new Map(remote.map((item) => [config.keyOf(item), item]));
  const keys = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
  const out: T[] = [];
  for (const key of keys) {
    const b = baseMap.get(key);
    const l = localMap.get(key);
    const r = remoteMap.get(key);
    if (!b) {
      if (l && !r) out.push(clone(l));
      else if (r && !l) out.push(clone(r));
      else if (l && r) {
        if (eq(l, r)) out.push(clone(l));
        else {
          const label = config.label(l, key);
          const choice = resolveConflict(state, `${config.kind} ${key} was added on both sides with different data`, {
            id: `both-added:${config.kind}:${key}`,
            kind: 'other',
            summary: `${label} was added on both sides with different data. Choose which side to keep for this item.`,
            label,
            localValue: config.preview(l),
            remoteValue: config.preview(r),
            localExists: true,
            remoteExists: true,
            choices: ['local', 'remote'],
          });
          if (choice === 'local') out.push(clone(l));
          else if (choice === 'remote') out.push(clone(r));
        }
      }
      continue;
    }
    if (!l && !r) continue;
    if (!l || !r) {
      const remaining = (l ?? r)!;
      if (eq(remaining, b)) continue;
      // Name the item by its base form so the card shows what was deleted
      // next to the remaining side's edited preview.
      const label = config.label(b, key);
      const localDeleted = !l;
      const choice = resolveConflict(state, `${config.kind} ${key} was deleted on one side and changed on the other`, {
        id: `delete:${config.kind}:${key}`,
        kind: 'delete-vs-edit',
        summary: localDeleted
          ? `${label} was deleted locally and changed remotely.`
          : `${label} was changed locally and deleted remotely.`,
        label,
        localExists: Boolean(l),
        remoteExists: Boolean(r),
        localValue: l ? config.preview(l) : undefined,
        remoteValue: r ? config.preview(r) : undefined,
        choices: ['local', 'remote'],
      });
      if (choice === 'local' && l) out.push(clone(l));
      else if (choice === 'remote' && r) out.push(clone(r));
      continue;
    }
    const merged = config.mergeItem(b, l, r, key, state);
    if (merged) out.push(merged);
  }
  return out;
}

/**
 * Older change-log conflicts. Resolving one picks that side's whole op log,
 * because older rows are not append-only enough to mix safely with the other
 * side's new rows.
 */
function mergeOpLog(
  baseIn: SyncSnapshotOp[],
  localIn: SyncSnapshotOp[],
  remoteIn: SyncSnapshotOp[],
): { ok: true; ops: SyncSnapshotOp[] } | { ok: false; message: string; detail: MergeConflictDetail } {
  // Older snapshots predate redoOf. Treat a missing field as null so the same
  // older rows compare equal and merge output has one canonical shape.
  const normalize = (op: SyncSnapshotOp): SyncSnapshotOp => ({ ...op, redoOf: op.redoOf ?? null });
  const base = baseIn.map(normalize);
  const local = localIn.map(normalize);
  const remote = remoteIn.map(normalize);
  const baseMap = new Map(base.map((op) => [op.id, op]));
  const sameBase = (list: SyncSnapshotOp[]): boolean => {
    const seen = new Map<number, SyncSnapshotOp>();
    for (const op of list) {
      if (baseMap.has(op.id)) seen.set(op.id, op);
    }
    if (seen.size !== baseMap.size) return false;
    for (const [id, baseOp] of baseMap) {
      if (!eq(seen.get(id), baseOp)) return false;
    }
    return true;
  };
  const olderChanged = !sameBase(local) || !sameBase(remote);
  const colliding = new Set<number>();
  for (const list of [local, remote]) {
    const byId = new Map(list.map((op) => [op.id, op]));
    for (const [id, baseOp] of baseMap) {
      const candidate = byId.get(id);
      if (candidate && !eq(candidate, baseOp) && (candidate.action !== baseOp.action || candidate.targetId !== baseOp.targetId)) {
        colliding.add(id);
      }
    }
  }
  if (olderChanged || colliding.size > 0) {
    const collisionList = [...colliding].sort((a, b) => a - b);
    const message = collisionList.length > 0 ? 'op_log has colliding ids' : 'op_log has changes to older entries on both sides';
    return {
      ok: false,
      message,
      detail: {
        id: 'oplog',
        kind: 'older-op-log',
        summary:
          collisionList.length > 0
            ? `Change log ids collide (${collisionList.map((id) => `#${id}`).join(', ')}). Choosing a side keeps that side's history; newer ops from the other side may be lost.`
            : "Change log has changes to older entries on both sides. Choosing a side keeps that side's history; newer ops from the other side may be lost.",
        label: 'Change log',
        field: 'opLog',
        localValue: `${local.length} history entries; newest #${local.length ? local[local.length - 1].id : 'none'}`,
        remoteValue: `${remote.length} history entries; newest #${remote.length ? remote[remote.length - 1].id : 'none'}`,
        choices: ['local', 'remote'],
      },
    };
  }
  const localNew = local.filter((op) => !baseMap.has(op.id));
  const remoteNew = remote.filter((op) => !baseMap.has(op.id));
  const maxId = Math.max(0, ...base.map((op) => op.id), ...local.map((op) => op.id));
  let next = maxId + 1;
  const remap = new Map<number, number>();
  for (const op of remoteNew) remap.set(op.id, next++);
  const merged = [
    ...base.map((op) => clone(op)),
    ...localNew.map((op) => clone(op)),
    ...remoteNew.map((op) => ({
      ...clone(op),
      id: remap.get(op.id)!,
      revertOf: op.revertOf !== null && remap.has(op.revertOf) ? remap.get(op.revertOf)! : op.revertOf,
      revertedBy: op.revertedBy !== null && remap.has(op.revertedBy) ? remap.get(op.revertedBy)! : op.revertedBy,
      redoOf: op.redoOf === null || op.redoOf === undefined ? null : remap.has(op.redoOf) ? remap.get(op.redoOf)! : op.redoOf,
    })),
  ].sort((a, b) => a.id - b.id);
  return { ok: true, ops: merged };
}

function validComment(comment: Comment | undefined): comment is Comment {
  return Boolean(
    comment &&
      typeof comment.id === 'string' &&
      typeof comment.pageId === 'string' &&
      typeof comment.author === 'string' &&
      typeof comment.body === 'string' &&
      typeof comment.createdAt === 'string',
  );
}

/**
 * Comments are append-mostly records. Union by id keeps comments added on
 * either side and never drops a comment that one side no longer lists (for
 * example an older snapshot without comments). A differing value across
 * snapshots is a real conflict that can keep local or remote content.
 */
function mergeComments(base: Comment[], local: Comment[], remote: Comment[], state: MergeState): Comment[] {
  const lists: Array<[name: string, list: Comment[]]> = [
    ['base', base],
    ['local', local],
    ['remote', remote],
  ];
  const byId = new Map<string, Comment>();
  let invalidIndex = 0;
  for (const [, list] of lists) {
    for (const comment of list) {
      if (!validComment(comment)) {
        resolveConflict(state, 'comment has an invalid shape', {
          id: `other:comment-invalid:${invalidIndex++}`,
          kind: 'other',
          summary: 'A comment has an invalid shape and cannot be merged automatically.',
          label: 'Comment',
          choices: [],
        });
        continue;
      }
      if (!byId.has(comment.id)) byId.set(comment.id, clone(comment));
    }
  }
  const maps = new Map<string, Map<string, Comment>>();
  for (const [name, list] of lists) {
    maps.set(name, new Map(list.filter(validComment).map((comment) => [comment.id, comment])));
  }
  const baseMap = maps.get('base')!;
  const localMap = maps.get('local')!;
  const remoteMap = maps.get('remote')!;
  for (const id of [...byId.keys()].sort()) {
    const candidates = [baseMap.get(id), localMap.get(id), remoteMap.get(id)].filter((item): item is Comment => Boolean(item));
    if (new Set(candidates.map((comment) => JSON.stringify(comment))).size <= 1) continue;
    const lc = localMap.get(id);
    const rc = remoteMap.get(id);
    const readable = lc ?? rc ?? baseMap.get(id) ?? byId.get(id)!;
    const choice = resolveConflict(state, `comment ${id} has different data across snapshots`, {
      id: `comment:${id}`,
      kind: 'same-field',
      summary: `Comment by ${readable.author} differs across snapshots (local ${formatValue(lc?.body)}, remote ${formatValue(rc?.body)})`,
      label: `Comment by ${readable.author}`,
      field: 'body',
      localValue: lc ? previewValue(lc.body) : undefined,
      remoteValue: rc ? previewValue(rc.body) : undefined,
      localExists: Boolean(lc),
      remoteExists: Boolean(rc),
      choices: ['local', 'remote'],
    });
    if (choice === 'local' && lc) byId.set(id, clone(lc));
    else if (choice === 'remote' && rc) byId.set(id, clone(rc));
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Saved views merge by id. Independent fields of one view merge field-by-field.
 * A same-view clash, a both-added mismatch, or delete-versus-edit is one
 * guided choice for the whole view, with the stable id savedView:<id>.
 */
function mergeSavedViews(
  base: SavedView[],
  local: SavedView[],
  remote: SavedView[],
  state: MergeState,
): SavedView[] {
  const baseMap = new Map(base.map((view) => [view.id, view]));
  const localMap = new Map(local.map((view) => [view.id, view]));
  const remoteMap = new Map(remote.map((view) => [view.id, view]));
  const ids = [...new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()])].sort();
  const out: SavedView[] = [];
  const labelFor = (view: SavedView | undefined, id: string): string =>
    `Saved view "${clip(String(view?.name ?? id), 60)}"`;
  const preview = (view: SavedView): string =>
    clip(`${view.name} · #${view.tag} · ${view.kind} · filter ${JSON.stringify(view.filter)} · sort ${view.sortField} ${view.sortDirection}`);
  for (const id of ids) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    if (!b) {
      if (l && !r) {
        out.push(clone(l));
        continue;
      }
      if (r && !l) {
        out.push(clone(r));
        continue;
      }
      if (!l || !r) continue;
      if (eq(l, r)) {
        out.push(clone(l));
        continue;
      }
      const label = labelFor(l, id);
      const choice = resolveConflict(state, `${label} was added on both sides with different data.`, {
        id: `savedView:${id}`,
        kind: 'other',
        summary: `${label} was added on both sides with different data. Choose which side to keep for this view.`,
        label,
        localValue: preview(l),
        remoteValue: preview(r),
        localExists: true,
        remoteExists: true,
        choices: ['local', 'remote'],
      });
      if (choice === 'local') out.push(clone(l));
      else if (choice === 'remote') out.push(clone(r));
      continue;
    }
    if (!l && !r) continue;
    if (!l || !r) {
      const remaining = (l ?? r)!;
      if (eq(remaining, b)) continue;
      const lDeleted = !l;
      const label = labelFor(b, id);
      const choice = resolveConflict(
        state,
        lDeleted
          ? `${label} was deleted locally and changed remotely.`
          : `${label} was changed locally and deleted remotely.`,
        {
          id: `savedView:${id}`,
          kind: 'delete-vs-edit',
          summary: lDeleted
            ? `${label} was deleted locally and changed remotely.`
            : `${label} was changed locally and deleted remotely.`,
          label,
          localExists: Boolean(l),
          remoteExists: Boolean(r),
          localValue: l ? preview(l) : undefined,
          remoteValue: r ? preview(r) : undefined,
          choices: ['local', 'remote'],
        },
      );
      if (choice === 'local' && l) out.push(clone(l));
      else if (choice === 'remote' && r) out.push(clone(r));
      continue;
    }
    if (eq(l, r)) {
      out.push(clone(l));
      continue;
    }
    if (eq(l, b)) {
      out.push(clone(r));
      continue;
    }
    if (eq(r, b)) {
      out.push(clone(l));
      continue;
    }

    const merged = clone(l) as unknown as Plain;
    const bFields = b as unknown as Plain;
    const lFields = l as unknown as Plain;
    const rFields = r as unknown as Plain;
    const conflictFields: string[] = [];
    const keys = new Set([...Object.keys(bFields), ...Object.keys(lFields), ...Object.keys(rFields)]);
    for (const key of keys) {
      const bv = bFields[key];
      const lv = lFields[key];
      const rv = rFields[key];
      const lChanged = !eq(lv, bv);
      const rChanged = !eq(rv, bv);
      if (!lChanged) merged[key] = clone(rv);
      else if (!rChanged) merged[key] = clone(lv);
      else if (eq(lv, rv)) merged[key] = clone(lv);
      else conflictFields.push(key);
    }
    if (conflictFields.length === 0) {
      out.push(merged as unknown as SavedView);
      continue;
    }
    conflictFields.sort();
    const label = labelFor(l, id);
    const choice = resolveConflict(state, `${label} has conflicting changes across snapshots.`, {
      id: `savedView:${id}`,
      kind: 'same-field',
      summary: `${label} differs across snapshots (local ${formatValue(l.name)}, remote ${formatValue(r.name)}). Choose which side to keep for this view.`,
      label,
      field: conflictFields[0],
      localValue: preview(l),
      remoteValue: preview(r),
      localExists: true,
      remoteExists: true,
      choices: ['local', 'remote'],
    });
    if (choice === 'local') out.push(clone(l));
    else if (choice === 'remote') out.push(clone(r));
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * Attachment blobs are content-addressed. Union by id keeps every blob any
 * side knows, because deletion and garbage collection are not supported (old
 * ops, versions and restored blocks may still reference it). If the same id
 * carries different bytes or metadata, the guided `blob:<id>` conflict chooses
 * one whole record.
 */
function mergeBlobs(
  base: SyncSnapshotBlob[],
  local: SyncSnapshotBlob[],
  remote: SyncSnapshotBlob[],
  state: MergeState,
): SyncSnapshotBlob[] {
  const baseMap = new Map(base.map((blob) => [blob.id, blob]));
  const localMap = new Map(local.map((blob) => [blob.id, blob]));
  const remoteMap = new Map(remote.map((blob) => [blob.id, blob]));
  const ids = [...new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()])].sort();
  const out: SyncSnapshotBlob[] = [];
  for (const id of ids) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    if (l && r && eq(l, r)) {
      out.push(clone(l));
      continue;
    }
    if (l && !r) {
      out.push(clone(l));
      continue;
    }
    if (r && !l) {
      out.push(clone(r));
      continue;
    }
    if (!l || !r) {
      if (b) out.push(clone(b));
      continue;
    }
    const label = `Attachment blob ${id.slice(0, 16)}…`;
    const choice = resolveConflict(state, `attachment blob ${id} has different data across snapshots`, {
      id: `blob:${id}`,
      kind: 'other',
      summary: `${label} has different bytes or metadata across snapshots. Choose which side to keep for this blob.`,
      label,
      localValue: `${l.size} bytes, ${l.chunks.length} chunks`,
      remoteValue: `${r.size} bytes, ${r.chunks.length} chunks`,
      localExists: true,
      remoteExists: true,
      choices: ['local', 'remote'],
    });
    if (choice === 'local') out.push(clone(l));
    else if (choice === 'remote') out.push(clone(r));
  }
  return out;
}

function trashPreview(entry: StoredTrashEntry): string {
  const count = Array.isArray(entry.snapshot?.blocks) ? entry.snapshot.blocks.length : 0;
  return clip(`${clip(entry.title, 80)} · deleted ${entry.deletedAt} · ${count} ${count === 1 ? 'block' : 'blocks'}`);
}

/**
 * Deleted-page snapshots merge by page id. Independent entries and deletions
 * union; changes to different fields of one entry merge. Any conflict for a
 * page uses the stable id `trash:<pageId>` with Local/Remote choices.
 */
function mergeTrash(
  baseIn: StoredTrashEntry[],
  localIn: StoredTrashEntry[],
  remoteIn: StoredTrashEntry[],
  state: MergeState,
): StoredTrashEntry[] {
  const lists: Array<[name: string, list: StoredTrashEntry[]]> = [
    ['base', baseIn],
    ['local', localIn],
    ['remote', remoteIn],
  ];
  const maps = new Map<string, Map<string, StoredTrashEntry>>();
  let invalidIndex = 0;
  for (const [name, list] of lists) {
    const map = new Map<string, StoredTrashEntry>();
    maps.set(name, map);
    if (!Array.isArray(list)) {
      resolveConflict(state, `trash in ${name} snapshot has an invalid shape`, {
        id: `trash:invalid:${invalidIndex++}`,
        kind: 'other',
        summary: 'The trash list has an invalid shape and cannot be merged automatically.',
        label: 'Trash',
        choices: [],
      });
      continue;
    }
    for (const raw of list) {
      const entry = normalizeTrashEntry(raw, { strict: true });
      const duplicate = entry ? map.has(entry.pageId) : false;
      if (!entry || duplicate) {
        resolveConflict(state, `trash in ${name} snapshot has an invalid or duplicate entry`, {
          id: `trash:invalid:${invalidIndex++}`,
          kind: 'other',
          summary: 'A trash entry is malformed or duplicated and cannot be merged automatically.',
          label: 'Trash',
          choices: [],
        });
        continue;
      }
      map.set(entry.pageId, entry);
    }
  }
  const baseMap = maps.get('base')!;
  const localMap = maps.get('local')!;
  const remoteMap = maps.get('remote')!;
  const ids = [...new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()])].sort();
  const out: StoredTrashEntry[] = [];
  const labelFor = (entry: StoredTrashEntry | undefined, id: string): string =>
    `Trash entry "${clip(String(entry?.title ?? id), 60)}"`;
  for (const id of ids) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    if (!b) {
      if (l && !r) {
        out.push(clone(l));
        continue;
      }
      if (r && !l) {
        out.push(clone(r));
        continue;
      }
      if (!l || !r) continue;
      if (eq(l, r)) {
        out.push(clone(l));
        continue;
      }
      const label = labelFor(l, id);
      const choice = resolveConflict(state, `${label} was added on both sides with different data.`, {
        id: `trash:${id}`,
        kind: 'other',
        summary: `${label} was added on both sides with different data. Choose which side to keep for this trash entry.`,
        label,
        localValue: trashPreview(l),
        remoteValue: trashPreview(r),
        localExists: true,
        remoteExists: true,
        choices: ['local', 'remote'],
      });
      if (choice === 'local') out.push(clone(l));
      else if (choice === 'remote') out.push(clone(r));
      continue;
    }
    if (!l && !r) continue;
    if (!l || !r) {
      const remaining = (l ?? r)!;
      if (eq(remaining, b)) continue;
      const localDeleted = !l;
      const label = labelFor(b, id);
      const summary = localDeleted
        ? `${label} was deleted locally and changed remotely.`
        : `${label} was changed locally and deleted remotely.`;
      const choice = resolveConflict(state, summary, {
        id: `trash:${id}`,
        kind: 'delete-vs-edit',
        summary,
        label,
        localExists: Boolean(l),
        remoteExists: Boolean(r),
        localValue: l ? trashPreview(l) : undefined,
        remoteValue: r ? trashPreview(r) : undefined,
        choices: ['local', 'remote'],
      });
      if (choice === 'local' && l) out.push(clone(l));
      else if (choice === 'remote' && r) out.push(clone(r));
      continue;
    }
    if (eq(l, r)) {
      out.push(clone(l));
      continue;
    }
    if (eq(l, b)) {
      out.push(clone(r));
      continue;
    }
    if (eq(r, b)) {
      out.push(clone(l));
      continue;
    }

    const merged = clone(l) as unknown as Plain;
    const conflictFields: string[] = [];
    const keys = new Set([
      ...Object.keys(b as unknown as Plain),
      ...Object.keys(l as unknown as Plain),
      ...Object.keys(r as unknown as Plain),
    ]);
    for (const key of keys) {
      const bv = (b as unknown as Plain)[key];
      const lv = (l as unknown as Plain)[key];
      const rv = (r as unknown as Plain)[key];
      const lChanged = !eq(lv, bv);
      const rChanged = !eq(rv, bv);
      if (!lChanged) merged[key] = clone(rv);
      else if (!rChanged) merged[key] = clone(lv);
      else if (eq(lv, rv)) merged[key] = clone(lv);
      else conflictFields.push(key);
    }
    if (conflictFields.length === 0) {
      const normalized = normalizeTrashEntry(merged, { strict: true });
      if (normalized) {
        out.push(normalized);
        continue;
      }
    }
    conflictFields.sort();
    const label = labelFor(l, id);
    const choice = resolveConflict(state, `${label} has conflicting changes across snapshots.`, {
      id: `trash:${id}`,
      kind: 'same-field',
      summary: `${label} has conflicting changes across snapshots. Choose which side to keep for this trash entry.`,
      label,
      field: conflictFields[0],
      localValue: trashPreview(l),
      remoteValue: trashPreview(r),
      localExists: true,
      remoteExists: true,
      choices: ['local', 'remote'],
    });
    if (choice === 'local') out.push(clone(l));
    else if (choice === 'remote') out.push(clone(r));
  }
  return out.sort(compareTrashEntries);
}

export function mergeSnapshots(
  base: SyncSnapshotData,
  local: SyncSnapshotData,
  remote: SyncSnapshotData,
  options: MergeSnapshotOptions = {},
): SnapshotMergeResult {
  const state: MergeState = {
    conflicts: [],
    details: [],
    resolutions: { ...(options.resolutions ?? {}) },
    seen: new Set<string>(),
  };
  if (base.notebookId !== local.notebookId || base.notebookId !== remote.notebookId) {
    return {
      ok: false,
      conflicts: ['snapshot notebook id mismatch'],
      details: [
        {
          id: 'other:notebook-id',
          kind: 'other',
          summary: 'The snapshots belong to different notebooks.',
          label: 'Notebook',
          choices: [],
        },
      ],
    };
  }

  const tags = mergeByKey<TagSchema>(
    base.tags,
    local.tags,
    remote.tags,
    {
      kind: 'tag',
      keyOf: (tag) => tag.name,
      label: (_tag, key) => `Tag #${key}`,
      preview: (tag) => `#${tag.name} · ${tag.icon}/${tag.color} · ${Array.isArray(tag.fields) ? tag.fields.length : 0} fields`,
      mergeItem: (b, l, r, key, next) => ({
        ...mergeRecord<TagSchema>(b, l, r, { idPrefix: `tag:${key}`, label: `Tag #${key}`, message: `tag #${key}` }, next),
        name: key,
      }),
    },
    state,
  ).sort((a, b) => a.name.localeCompare(b.name));

  const pages = mergeByKey<SyncSnapshotPage>(
    base.pages,
    local.pages,
    remote.pages,
    {
      kind: 'page',
      keyOf: (page) => page.id,
      label: (page, key) => `Page "${clip(String(page?.title ?? key).trim() || key, 60)}"`,
      preview: (page) => `${page.title} (position ${page.position}, parent ${page.parentId ?? 'top level'})`,
      mergeItem: (b, l, r, key, next) => {
        const label = `Page "${clip(String(b.title ?? key).trim() || key, 60)}"`;
        const merged = mergeRecord(b, l, r, { idPrefix: `page:${key}`, label, message: `page ${key}` }, next);
        return { ...merged, id: key, parentId: merged.parentId ?? null };
      },
    },
    state,
  ).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  const blocks = mergeByKey<SyncSnapshotBlock>(
    base.blocks,
    local.blocks,
    remote.blocks,
    {
      kind: 'block',
      keyOf: (block) => block.id,
      label: (block, key) => `Block "${clip(String(block?.text ?? '').replace(/\s+/g, ' ').trim() || key, 60)}"`,
      preview: (block) => previewValue(block.text),
      mergeItem: (b, l, r, key, next) => {
        const label = `Block "${clip(String(b.text ?? '').replace(/\s+/g, ' ').trim() || key, 60)}"`;
        return { ...mergeRecord(b, l, r, { idPrefix: `block:${key}`, label, message: `block ${key}` }, next), id: key };
      },
    },
    state,
  ).sort((a, b) => a.id.localeCompare(b.id));

  const mergedBlockMap = new Map(blocks.map((block) => [block.id, block]));
  const blockName = (id: string): string => {
    const text = String(mergedBlockMap.get(id)?.text ?? '').replace(/\s+/g, ' ').trim();
    return text || id;
  };
  const entityLabel = (id: string): string => `Entity "${clip(blockName(id), 60)}"`;
  const entityPreview = (entity: { tag: string; fields: Record<string, unknown> }): string => {
    const fields = Object.entries(entity.fields ?? {})
      .map(([key, value]) => `${key}=${formatValue(value)}`)
      .join(', ');
    return clip(`${entity.tag}: ${fields}`);
  };
  const entities = mergeByKey(
    base.entities,
    local.entities,
    remote.entities,
    {
      kind: 'entity',
      keyOf: (entity) => entity.id,
      label: (entity, key) => entityLabel(entity?.id ?? key),
      preview: entityPreview,
      mergeItem: (b, l, r, key, next) => {
        const block = mergedBlockMap.get(key);
        if (!block || !block.tag) {
          if (!eq(l, b) || !eq(r, b)) {
            resolveConflict(next, `entity ${key} has edits but no tagged block after merge`, {
              id: `other:entity:${key}:untagged`,
              kind: 'other',
              summary: `${entityLabel(key)} has edits but no tagged block after merge.`,
              label: entityLabel(key),
              localValue: entityPreview(l),
              remoteValue: entityPreview(r),
              choices: [],
            });
          }
          return null;
        }
        const fields = mergeFields(
          b.fields,
          l.fields,
          r.fields,
          { idPrefix: `entity:${key}`, label: entityLabel(key), message: `entity ${key}` },
          next,
        );
        return { id: key, tag: block.tag, fields };
      },
    },
    state,
  ).sort((a, b) => a.id.localeCompare(b.id));

  const connections = mergeByKey<ConnectionRecord>(
    base.connections,
    local.connections,
    remote.connections,
    {
      kind: 'connection',
      keyOf: (connection) => connection.name,
      label: (connection, key) => `Connection ${connection?.name ?? key}`,
      preview: (connection) => `${connection.name} · ${connection.policy}`,
      mergeItem: (b, l, r, key, next) => ({
        ...mergeRecord<ConnectionRecord>(
          b,
          l,
          r,
          { idPrefix: `connection:${key}`, label: `Connection ${key}`, message: `connection ${key}` },
          next,
        ),
        name: key,
      }),
    },
    state,
  ).sort((a, b) => a.name.localeCompare(b.name));

  const baseComments = base.comments ?? [];
  const localComments = local.comments ?? [];
  const remoteComments = remote.comments ?? [];
  const comments = mergeComments(baseComments, localComments, remoteComments, state);
  const baseSavedViews = base.savedViews ?? [];
  const localSavedViews = local.savedViews ?? [];
  const remoteSavedViews = remote.savedViews ?? [];
  const savedViews = mergeSavedViews(baseSavedViews, localSavedViews, remoteSavedViews, state);
  const blobs = mergeBlobs(base.blobs ?? [], local.blobs ?? [], remote.blobs ?? [], state);
  const mergedTrash = mergeTrash(base.trash ?? [], local.trash ?? [], remote.trash ?? [], state);
  const activePageIds = new Set(pages.map((page) => page.id));
  const trash = mergedTrash.filter((entry) => !activePageIds.has(entry.pageId));

  let mergedOpLog: SyncSnapshotOp[] | null = null;
  const opLogResult = mergeOpLog(base.opLog, local.opLog, remote.opLog);
  if (opLogResult.ok) mergedOpLog = opLogResult.ops;
  else {
    const choice = resolveConflict(state, opLogResult.message, opLogResult.detail);
    if (choice === 'local' || choice === 'remote') {
      const chosen = choice === 'local' ? local.opLog : remote.opLog;
      mergedOpLog = chosen
        .map((op) => ({ ...op, redoOf: op.redoOf ?? null }))
        .sort((a, b) => a.id - b.id)
        .map((op) => clone(op));
    }
  }
  if (state.conflicts.length > 0 || state.details.length > 0 || !mergedOpLog) {
    return { ok: false, conflicts: [...new Set(state.conflicts)], details: state.details };
  }

  const snapshot: SyncSnapshotData = {
    format: 'endpaper-sync-snapshot',
    version: 1,
    notebookId: local.notebookId,
    tags,
    pages,
    blocks,
    entities,
    opLog: mergedOpLog,
    connections,
    comments,
    savedViews,
    blobs,
    trash,
  };
  const mergedDetails = [
    ...(eq(local.blocks, remote.blocks) ? [] : ['blocks']),
    ...(eq(local.entities, remote.entities) ? [] : ['entities']),
    ...(eq(local.opLog, remote.opLog) ? [] : ['op_log']),
    ...(eq(localComments, remoteComments) ? [] : ['comments']),
    ...(eq(localSavedViews, remoteSavedViews) ? [] : ['savedViews']),
    ...(eq(local.blobs ?? [], remote.blobs ?? []) ? [] : ['blobs']),
    ...(eq(local.trash ?? [], remote.trash ?? []) ? [] : ['trash']),
  ];
  return { ok: true, snapshot, mergedDetails };
}

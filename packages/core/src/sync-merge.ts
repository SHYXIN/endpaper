import type {
  Comment,
  ConnectionRecord,
  SyncSnapshotBlock,
  SyncSnapshotData,
  SyncSnapshotOp,
  SyncSnapshotPage,
  TagSchema,
} from './types.js';

export type SnapshotMergeResult =
  | { ok: true; snapshot: SyncSnapshotData; mergedDetails: string[] }
  | { ok: false; conflicts: string[] };

type Plain = Record<string, unknown>;

const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

function mergeFields(base: Plain, local: Plain, remote: Plain, label: string, conflicts: string[]): Plain {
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
      conflicts.push(`${label}.${key}`);
      value = r;
    }
    if (value !== undefined) out[key] = clone(value);
  }
  return out;
}

function mergeByKey<T>(
  base: T[],
  local: T[],
  remote: T[],
  keyOf: (item: T) => string,
  kind: string,
  mergeItem: (baseItem: T, localItem: T, remoteItem: T, key: string, conflicts: string[]) => T | null,
  conflicts: string[],
): T[] {
  const baseMap = new Map(base.map((item) => [keyOf(item), item]));
  const localMap = new Map(local.map((item) => [keyOf(item), item]));
  const remoteMap = new Map(remote.map((item) => [keyOf(item), item]));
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
        else conflicts.push(`${kind} ${key} was added on both sides with different data`);
      }
      continue;
    }
    if (!l && !r) continue;
    if (!l || !r) {
      const remaining = (l ?? r)!;
      if (eq(remaining, b)) continue;
      conflicts.push(`${kind} ${key} was deleted on one side and changed on the other`);
      continue;
    }
    const merged = mergeItem(b, l, r, key, conflicts);
    if (merged) out.push(merged);
  }
  return out;
}

function mergeRecord<T>(base: T, local: T, remote: T, label: string, conflicts: string[]): T {
  return mergeFields(base as unknown as Plain, local as unknown as Plain, remote as unknown as Plain, label, conflicts) as unknown as T;
}

function mergeOpLog(
  baseIn: SyncSnapshotOp[],
  localIn: SyncSnapshotOp[],
  remoteIn: SyncSnapshotOp[],
): { ops: SyncSnapshotOp[] } | { conflict: string } {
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
  if (!sameBase(local) || !sameBase(remote)) return { conflict: 'op_log has changes to older entries on both sides' };
  const localNew = local.filter((op) => !baseMap.has(op.id));
  const remoteNew = remote.filter((op) => !baseMap.has(op.id));
  const baseIds = new Set(base.map((op) => op.id));
  if ([...localNew, ...remoteNew].some((op) => baseIds.has(op.id))) {
    return { conflict: 'op_log has colliding ids' };
  }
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
  return { ops: merged };
}

/**
 * Comments are append-mostly records. Union by id keeps comments added on
 * either side and never drops a comment that one side no longer lists (for
 * example an older snapshot without comments). The same id with different
 * content is a real conflict rather than a silent pick.
 */
function mergeComments(base: Comment[], local: Comment[], remote: Comment[], conflicts: string[]): Comment[] {
  const byId = new Map<string, Comment>();
  for (const list of [base, local, remote]) {
    for (const comment of list) {
      if (
        !comment ||
        typeof comment.id !== 'string' ||
        typeof comment.pageId !== 'string' ||
        typeof comment.author !== 'string' ||
        typeof comment.body !== 'string' ||
        typeof comment.createdAt !== 'string'
      ) {
        conflicts.push('comment has an invalid shape');
        continue;
      }
      const existing = byId.get(comment.id);
      if (!existing) byId.set(comment.id, clone(comment));
      else if (!eq(existing, comment)) conflicts.push(`comment ${comment.id} has different data across snapshots`);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function mergeSnapshots(base: SyncSnapshotData, local: SyncSnapshotData, remote: SyncSnapshotData): SnapshotMergeResult {
  const conflicts: string[] = [];
  if (base.notebookId !== local.notebookId || base.notebookId !== remote.notebookId) {
    return { ok: false, conflicts: ['snapshot notebook id mismatch'] };
  }

  const tags = mergeByKey<TagSchema>(
    base.tags,
    local.tags,
    remote.tags,
    (tag) => tag.name,
    'tag',
    (b, l, r, key, list) => ({ ...mergeRecord<TagSchema>(b, l, r, `tag #${key}`, list), name: key }),
    conflicts,
  ).sort((a, b) => a.name.localeCompare(b.name));

  const pages = mergeByKey<SyncSnapshotPage>(
    base.pages,
    local.pages,
    remote.pages,
    (page) => page.id,
    'page',
    (b, l, r, key, list) => {
      const merged = mergeRecord(b, l, r, `page ${key}`, list);
      return { ...merged, id: key, parentId: merged.parentId ?? null };
    },
    conflicts,
  ).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  const blocks = mergeByKey<SyncSnapshotBlock>(
    base.blocks,
    local.blocks,
    remote.blocks,
    (block) => block.id,
    'block',
    (b, l, r, key, list) => ({ ...mergeRecord(b, l, r, `block ${key}`, list), id: key }),
    conflicts,
  ).sort((a, b) => a.id.localeCompare(b.id));

  const mergedBlockMap = new Map(blocks.map((block) => [block.id, block]));
  const entities = mergeByKey(
    base.entities,
    local.entities,
    remote.entities,
    (entity) => entity.id,
    'entity',
    (b, l, r, key, list) => {
      const block = mergedBlockMap.get(key);
      if (!block || !block.tag) {
        if (!eq(l, b) || !eq(r, b)) list.push(`entity ${key} has edits but no tagged block after merge`);
        return null;
      }
      const fields = mergeFields(b.fields, l.fields, r.fields, `entity ${key}`, list);
      return { id: key, tag: block.tag, fields };
    },
    conflicts,
  ).sort((a, b) => a.id.localeCompare(b.id));

  const connections = mergeByKey<ConnectionRecord>(
    base.connections,
    local.connections,
    remote.connections,
    (connection) => connection.name,
    'connection',
    (b, l, r, key, list) => ({ ...mergeRecord(b, l, r, `connection ${key}`, list), name: key }),
    conflicts,
  ).sort((a, b) => a.name.localeCompare(b.name));

  const baseComments = base.comments ?? [];
  const localComments = local.comments ?? [];
  const remoteComments = remote.comments ?? [];
  const comments = mergeComments(baseComments, localComments, remoteComments, conflicts);

  const opLogResult = mergeOpLog(base.opLog, local.opLog, remote.opLog);
  if ('conflict' in opLogResult) {
    conflicts.push(opLogResult.conflict);
    return { ok: false, conflicts };
  }
  if (conflicts.length > 0) return { ok: false, conflicts: [...new Set(conflicts)] };

  const snapshot: SyncSnapshotData = {
    format: 'endpaper-sync-snapshot',
    version: 1,
    notebookId: local.notebookId,
    tags,
    pages,
    blocks,
    entities,
    opLog: opLogResult.ops,
    connections,
    comments,
  };
  const mergedDetails = [
    ...(eq(local.blocks, remote.blocks) ? [] : ['blocks']),
    ...(eq(local.entities, remote.entities) ? [] : ['entities']),
    ...(eq(local.opLog, remote.opLog) ? [] : ['op_log']),
    ...(eq(localComments, remoteComments) ? [] : ['comments']),
  ];
  return { ok: true, snapshot, mergedDetails };
}

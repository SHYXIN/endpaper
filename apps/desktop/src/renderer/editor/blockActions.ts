import { TextSelection } from '@tiptap/pm/state';
import { makeBlockId } from './ids';

/**
 * Marks the one transaction that removes blocks picked in block-selection
 * mode. Only that controlled action may drop query, attachment, or divider
 * blocks without tripping the protected-block guard in blockExtension.
 */
export const BLOCK_BATCH_ACTION_META = 'endpaperBlockBatchAction';

export interface TopBlockEntry {
  id: string;
  depth: number;
  node: any;
}

export function topBlockEntries(doc: any): TopBlockEntry[] {
  const entries: TopBlockEntry[] = [];
  doc.forEach((node: any) => {
    entries.push({
      id: String(node.attrs.id ?? ''),
      depth: Math.max(0, Number(node.attrs.depth) || 0),
      node,
    });
  });
  return entries;
}

/** First index after the block at `index` that is not a deeper descendant. */
export function subtreeEnd(entries: TopBlockEntry[], index: number): number {
  const depth = entries[index]?.depth ?? 0;
  let end = index + 1;
  while (end < entries.length && entries[end].depth > depth) end += 1;
  return end;
}

function withDepth(node: any, depth: number): any {
  return node.type.create({ ...node.attrs, depth }, node.content);
}

/** A target inside the dragged block's own subtree (or the block itself) is not a drop target. */
export function canDropBlock(doc: any, draggedId: string, targetId: string): boolean {
  const entries = topBlockEntries(doc);
  const fromIndex = entries.findIndex((entry) => entry.id === draggedId);
  const targetIndex = entries.findIndex((entry) => entry.id === targetId);
  if (fromIndex < 0 || targetIndex < 0) return false;
  return targetIndex < fromIndex || targetIndex >= subtreeEnd(entries, fromIndex);
}

/**
 * Move one block and its subtree before or after the target block's subtree.
 * The moved root takes the target block's depth; descendants keep their
 * relative depth. This is one document-replacing transaction so the debounced
 * save logs it as a normal savePage diff and undo can reverse it.
 */
export function reorderBlockSubtree(
  editor: any,
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): boolean {
  const { state, view } = editor;
  const entries = topBlockEntries(state.doc);
  const fromIndex = entries.findIndex((entry) => entry.id === draggedId);
  const targetIndex = entries.findIndex((entry) => entry.id === targetId);
  if (fromIndex < 0 || targetIndex < 0) return false;
  const fromEnd = subtreeEnd(entries, fromIndex);
  if (targetIndex >= fromIndex && targetIndex < fromEnd) return false;

  const targetDepth = entries[targetIndex].depth;
  const delta = targetDepth - entries[fromIndex].depth;
  const remaining = [...entries.slice(0, fromIndex), ...entries.slice(fromEnd)];
  const targetRemainingIndex = remaining.findIndex((entry) => entry.id === targetId);
  if (targetRemainingIndex < 0) return false;
  const insertAt =
    position === 'before' ? targetRemainingIndex : subtreeEnd(remaining, targetRemainingIndex);

  const moving = entries.slice(fromIndex, fromEnd).map((entry, offset) => {
    const depth = offset === 0 ? targetDepth : Math.max(0, entry.depth + delta);
    return { ...entry, depth, node: withDepth(entry.node, depth) };
  });
  const reordered = [...remaining.slice(0, insertAt), ...moving, ...remaining.slice(insertAt)];
  const unchanged =
    reordered.length === entries.length &&
    reordered.every((entry, index) => entry.id === entries[index].id && entry.depth === entries[index].depth);
  if (unchanged) return false;

  const tr = state.tr.replaceWith(0, state.doc.content.size, reordered.map((entry) => entry.node));
  let movedStart = 0;
  for (let index = 0; index < insertAt; index += 1) movedStart += reordered[index].node.nodeSize;
  tr.setSelection(TextSelection.near(tr.doc.resolve(movedStart + 1)));
  view.dispatch(tr);
  return true;
}

/**
 * Remove exactly the selected blocks in one transaction. Unselected children
 * stay and are re-leveled so the depth list is still valid. Selecting every
 * block leaves one fresh empty paragraph because the schema needs a block.
 */
export function deleteBlocksByIds(editor: any, ids: Iterable<string>): boolean {
  const { state, view } = editor;
  const selected = new Set(ids);
  if (selected.size === 0) return false;
  const entries = topBlockEntries(state.doc);
  const remaining = entries.filter((entry) => !selected.has(entry.id));
  if (remaining.length === entries.length) return false;

  let next: TopBlockEntry[];
  if (remaining.length === 0) {
    const node = state.schema.nodes.block.create({
      id: makeBlockId(),
      kind: 'paragraph',
      tag: null,
      depth: 0,
      folded: false,
    });
    next = [{ id: String(node.attrs.id), depth: 0, node }];
  } else {
    let previousDepth = -1;
    next = remaining.map((entry, index) => {
      const depth = Math.max(0, Math.min(entry.depth, index === 0 ? 0 : previousDepth + 1));
      previousDepth = depth;
      return depth === entry.depth ? entry : { ...entry, depth, node: withDepth(entry.node, depth) };
    });
  }

  const tr = state.tr.replaceWith(0, state.doc.content.size, next.map((entry) => entry.node));
  tr.setMeta(BLOCK_BATCH_ACTION_META, true);
  if (remaining.length === 0) tr.setSelection(TextSelection.create(tr.doc, 1));
  view.dispatch(tr);
  return true;
}

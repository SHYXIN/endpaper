import type { Editor } from '@tiptap/core';
import type { InlineQuerySpec } from '@endpaper/core';
import { makeBlockId } from './ids';

/** Marks transactions that may add, rewrite, or remove a query block. */
export const QUERY_ACTION_META = 'endpaperQueryAction';

export function defaultInlineQuery(tag: string): InlineQuerySpec {
  return { version: 1, tag, filter: '', sort: 'name', direction: 'asc', limit: 10 };
}

/** Append a query block at the end of the document. */
export function appendInlineQuery(editor: Editor, tag: string): string {
  const { state, view } = editor;
  const id = makeBlockId();
  const text = JSON.stringify(defaultInlineQuery(tag));
  const node = state.schema.nodes.block.create(
    { id, kind: 'query', tag: null, depth: 0, folded: false },
    state.schema.text(text),
  );
  const tr = state.tr.insert(state.doc.content.size, node);
  tr.setMeta(QUERY_ACTION_META, true);
  view.dispatch(tr);
  return id;
}

/** Rewrite the JSON stored in one query block through the editor transaction. */
export function updateInlineQuery(editor: Editor, pos: number, nodeSize: number, text: string): void {
  const { state, view } = editor;
  const tr = state.tr.replaceWith(pos + 1, pos + nodeSize - 1, state.schema.text(text));
  tr.setMeta(QUERY_ACTION_META, true);
  view.dispatch(tr);
}

/** Remove one query block. The block's own Remove action is the only UI path. */
export function removeInlineQuery(editor: Editor, pos: number, nodeSize: number): void {
  const { state, view } = editor;
  const tr = state.tr.delete(pos, pos + nodeSize);
  tr.setMeta(QUERY_ACTION_META, true);
  view.dispatch(tr);
}

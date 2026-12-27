import type { Editor } from '@tiptap/core';
import type { AttachmentSpec } from '@endpaper/core';
import { attachmentText } from '@endpaper/core/attachments';
import { makeBlockId } from './ids';

/** Marks transactions that may add, rewrite, or remove an attachment block. */
export const ATTACHMENT_ACTION_META = 'endpaperAttachmentAction';

/** Append an attachment block at the end of the document. */
export function appendAttachment(editor: Editor, spec: AttachmentSpec): string {
  const { state, view } = editor;
  const id = makeBlockId();
  const node = state.schema.nodes.block.create(
    { id, kind: 'attachment', tag: null, depth: 0, folded: false },
    state.schema.text(attachmentText(spec)),
  );
  const tr = state.tr.insert(state.doc.content.size, node);
  tr.setMeta(ATTACHMENT_ACTION_META, true);
  view.dispatch(tr);
  return id;
}

/** Rewrite the JSON stored in one attachment block through the editor transaction. */
export function updateAttachment(editor: Editor, pos: number, nodeSize: number, spec: AttachmentSpec): void {
  const { state, view } = editor;
  const tr = state.tr.replaceWith(pos + 1, pos + nodeSize - 1, state.schema.text(attachmentText(spec)));
  tr.setMeta(ATTACHMENT_ACTION_META, true);
  view.dispatch(tr);
}

/** Remove one attachment block. The block's own Remove action is the only UI path. */
export function removeAttachment(editor: Editor, pos: number, nodeSize: number): void {
  const { state, view } = editor;
  const tr = state.tr.delete(pos, pos + nodeSize);
  tr.setMeta(ATTACHMENT_ACTION_META, true);
  view.dispatch(tr);
}

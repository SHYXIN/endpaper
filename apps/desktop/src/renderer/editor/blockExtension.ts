import { mergeAttributes, Node } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { BlockView } from './BlockView';
import { makeBlockId } from './ids';
import { QUERY_ACTION_META } from './inlineQuery';
import { ATTACHMENT_ACTION_META } from './attachment';
import { BLOCK_BATCH_ACTION_META } from './blockActions';
import { blockText } from './MentionExtension';

export const Doc = Node.create({
  name: 'doc',
  topNode: true,
  content: 'block+',
});

export const TextNode = Node.create({
  name: 'text',
  group: 'inline',
});

const normalizeKey = new PluginKey('endpaper-normalize');
const foldKey = new PluginKey('endpaper-fold');
const queryGuardKey = new PluginKey('endpaper-query-guard');
const plainTextKind = (kind: unknown): boolean =>
  kind === 'paragraph' || kind === 'heading' || kind === 'bullet' || kind === 'task';

const normalizePlugin = new Plugin({
  key: normalizeKey,
  appendTransaction(transactions: readonly Transaction[], _oldState, newState) {
    const commitTags = transactions.some((tr) => Boolean(tr.getMeta('endpaperCommitTags')));
    if (!transactions.some((tr) => tr.docChanged) && !commitTags) return null;
    let previousDepth = -1;
    let index = 0;
    const seen = new Set<string>();
    const fixes: Array<(tr: Transaction) => void> = [];

    newState.doc.forEach((node, offset) => {
      if (fixes.length > 0) return;
      const attrs = node.attrs as Record<string, unknown>;
      const text = blockText(node);
      const id = attrs.id as string | null;
      const pos = offset;
      const duplicate = Boolean(id) && seen.has(id as string);

      if (!id || duplicate) {
        const newId = makeBlockId();
        const newAttrs = duplicate
          ? { ...attrs, id: newId, kind: 'paragraph', tag: null, depth: Math.max(0, previousDepth), folded: false }
          : { ...attrs, id: newId };
        fixes.push((tr) => {
          tr.setNodeMarkup(pos, undefined, newAttrs);
        });
        return;
      }
      seen.add(id as string);

      const currentDepth = Number(attrs.depth) || 0;
      const depth = Math.max(0, Math.min(currentDepth, index === 0 ? 0 : previousDepth + 1));

      if (!attrs.tag && plainTextKind(attrs.kind)) {
        let markdownKind: string | null = null;
        let removeLength = 0;
        if (text === '---' || text === '--- ') {
          markdownKind = 'divider';
          removeLength = text.length;
        } else if (text.startsWith('# ') && text.length > 2) {
          markdownKind = 'heading';
          removeLength = 2;
        } else if (text.startsWith('- ') && text.length > 2) {
          markdownKind = 'bullet';
          removeLength = 2;
        } else if (text.startsWith('> ') && text.length > 2) {
          markdownKind = 'quote';
          removeLength = 2;
        } else if (/^```[ \n]/.test(text)) {
          markdownKind = 'code';
          removeLength = 4;
        }
        if (markdownKind) {
          fixes.push((tr) => {
            if (markdownKind === 'divider') {
              tr.delete(pos + 1, pos + 1 + node.content.size);
            } else {
              tr.delete(pos + 1, pos + 1 + removeLength);
            }
            tr.setNodeMarkup(pos, undefined, { ...attrs, id, kind: markdownKind, depth, folded: false });
          });
          return;
        }

        // While typing, only commit once whitespace follows the tag. On blur, Tab or Enter,
        // a tag at the very end of the block commits too.
        const tagPattern = commitTags ? /(?:^|\s)#([\p{L}\p{N}_-]+)\s*$/u : /(?:^|\s)#([\p{L}\p{N}_-]+)\s+$/u;
        const match = text.match(tagPattern);
        if (match && match.index !== undefined) {
          const tag = match[1].toLowerCase();
          const start = match.index;
          const newKind = tag === 'task' ? 'task' : attrs.kind === 'paragraph' ? 'bullet' : attrs.kind;
          fixes.push((tr) => {
            // Delete from the content end so earlier mention atoms do not
            // shift the character offsets of the trailing tag.
            const contentEnd = pos + 1 + node.content.size;
            tr.delete(contentEnd - (text.length - start), contentEnd);
            tr.setNodeMarkup(pos, undefined, { ...attrs, id, tag, kind: newKind, depth, folded: false });
          });
          return;
        }
      }

      if (depth !== currentDepth) {
        fixes.push((tr) => {
          tr.setNodeMarkup(pos, undefined, { ...attrs, id, depth });
        });
        return;
      }

      previousDepth = depth;
      index += 1;
    });

    if (fixes.length === 0) return null;
    const tr = newState.tr;
    fixes[0](tr);
    return tr;
  },
});

const foldPlugin = new Plugin({
  key: foldKey,
  props: {
    decorations(state) {
      const decorations: Decoration[] = [];
      let hideBelow: number | null = null;
      state.doc.forEach((node, offset) => {
        const depth = Number(node.attrs.depth) || 0;
        if (hideBelow !== null && depth > hideBelow) {
          decorations.push(Decoration.node(offset, offset + node.nodeSize, { class: 'is-fold-hidden' }));
          return;
        }
        if (hideBelow !== null) hideBelow = null;
        if (node.attrs.folded) hideBelow = depth;
      });
      return DecorationSet.create(state.doc, decorations);
    },
  },
});

/**
 * Query and attachment JSON is an implementation detail. Apart from the
 * explicit block actions, a transaction may not rewrite a protected block's
 * text or kind, drop the block, add one, or give it a tag. Structural edits
 * such as indent and fold still pass through.
 */
const queryGuardPlugin = new Plugin({
  key: queryGuardKey,
  filterTransaction(tr, state) {
    if (!tr.docChanged) return true;
    if (
      tr.getMeta(QUERY_ACTION_META) === true ||
      tr.getMeta(ATTACHMENT_ACTION_META) === true ||
      tr.getMeta(BLOCK_BATCH_ACTION_META) === true
    ) {
      return true;
    }
    const guarded = (kind: unknown) => kind === 'query' || kind === 'attachment';
    const snapshot = (doc: typeof state.doc) => {
      const blocks = new Map<string, { text: string; tag: unknown; kind: unknown }>();
      doc.forEach((node) => {
        if (guarded(node.attrs.kind)) {
          blocks.set(String(node.attrs.id), {
            text: node.textContent,
            tag: node.attrs.tag,
            kind: node.attrs.kind,
          });
        }
      });
      return blocks;
    };
    const before = snapshot(state.doc);
    const after = snapshot(tr.doc);
    if (after.size !== before.size) return false;
    for (const [id, block] of before) {
      const next = after.get(id);
      if (!next || next.text !== block.text || next.tag !== block.tag || next.kind !== block.kind) return false;
    }
    // A divider has no editable text and never gets a tag. It may be deleted
    // or reordered, but no transaction may turn it into another kind.
    const dividerIds = new Set<string>();
    state.doc.forEach((node) => {
      if (node.attrs.kind === 'divider') dividerIds.add(String(node.attrs.id));
    });
    let dividersValid = true;
    tr.doc.forEach((node) => {
      if (node.attrs.kind === 'divider' && (node.textContent !== '' || node.attrs.tag)) dividersValid = false;
      if (dividerIds.has(String(node.attrs.id)) && node.attrs.kind !== 'divider') dividersValid = false;
    });
    if (!dividersValid) return false;
    return true;
  },
});

const dividerInputKey = new PluginKey('endpaper-divider-input');

const dividerInputPlugin = new Plugin({
  key: dividerInputKey,
  props: {
    handleTextInput(view) {
      const { $from } = view.state.selection;
      if ($from.depth >= 1 && $from.node(1)?.attrs?.kind === 'divider') return true;
      return false;
    },
  },
});

function controlHasFocus(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  return Boolean(active?.closest?.('input, select, textarea, button'));
}

function findTopBlock(editor: any): { node: any; pos: number } | null {
  const { $from } = editor.state.selection;
  if ($from.depth < 1) return null;
  const node = $from.node(1);
  if (!node || node.type.name !== 'block') return null;
  return { node, pos: $from.before(1) };
}

function finalizeTrailingTag(editor: any): boolean {
  const target = findTopBlock(editor);
  if (!target) return false;
  if (['query', 'attachment', 'code', 'quote', 'divider'].includes(target.node.attrs.kind)) return false;
  if (target.node.attrs.tag) return false;
  if (!/(?:^|\s)#([\p{L}\p{N}_-]+)\s*$/u.test(blockText(target.node))) return false;
  editor.view.dispatch(editor.state.tr.setMeta('endpaperCommitTags', true));
  return true;
}

function insertCodeNewline(editor: any): boolean {
  const { state, view } = editor;
  const selection = state.selection;
  if (selection.$from.parent.type.name !== 'block') return false;
  if (!selection.empty && !selection.$from.sameParent(selection.$to)) return false;
  view.dispatch(state.tr.insertText('\n'));
  return true;
}

function changeDepth(editor: any, delta: number): boolean {
  const target = findTopBlock(editor);
  if (!target) return false;
  const { node, pos } = target;
  const current = Number(node.attrs.depth) || 0;
  const depth = Math.max(0, Math.min(8, current + delta));
  if (depth === current) return true;
  const tr = editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, depth });
  editor.view.dispatch(tr);
  return true;
}

function splitTopBlock(editor: any): boolean {
  const { state, view } = editor;
  const selection = state.selection;
  if (!selection.empty) return false;
  const target = findTopBlock(editor);
  if (!target) return false;
  const { node, pos } = target;
  if (node.attrs.kind === 'query' || node.attrs.kind === 'attachment') return false;
  const offset: number = selection.$from.parentOffset;
  const beforeContent = node.content.cut(0, offset);
  const afterContent = node.content.cut(offset);
  const beforeNode = node.type.create(node.attrs, beforeContent);
  const afterNode = node.type.create(
    {
      id: makeBlockId(),
      kind: 'paragraph',
      tag: null,
      depth: Number(node.attrs.depth) || 0,
      folded: false,
    },
    afterContent,
  );
  const tr = state.tr.replaceWith(pos, pos + node.nodeSize, [beforeNode, afterNode]);
  const cursor = pos + beforeNode.nodeSize + 1;
  tr.setSelection(TextSelection.create(tr.doc, cursor));
  view.dispatch(tr);
  return true;
}

function removeEmptyBlock(editor: any): boolean {
  const { state } = editor;
  const selection = state.selection;
  if (!selection.empty) return false;
  const target = findTopBlock(editor);
  if (!target) return false;
  if (target.node.attrs.kind === 'query' || target.node.attrs.kind === 'attachment') return false;
  if (blockText(target.node) !== '') return false;
  if (state.doc.childCount <= 1) return false;
  const { pos, node } = target;
  const tr = state.tr.delete(pos, pos + node.nodeSize);
  const near = Math.max(1, Math.min(pos - 1, tr.doc.content.size - 1));
  tr.setSelection(TextSelection.near(tr.doc.resolve(near)));
  editor.view.dispatch(tr);
  return true;
}

export const BlockExtension = Node.create({
  name: 'block',
  group: 'block',
  content: 'inline*',
  defining: true,
  selectable: false,
  whitespace: 'pre',

  addAttributes() {
    return {
      id: { default: null },
      kind: { default: 'paragraph' },
      tag: { default: null },
      depth: { default: 0 },
      folded: { default: false },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-block': '' }), 0];
  },

  addNodeView() {
    return ReactNodeViewRenderer(BlockView);
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => {
        if (controlHasFocus()) return false;
        const target = findTopBlock(this.editor);
        const kind = target?.node.attrs.kind;
        if (kind === 'code') return insertCodeNewline(this.editor);
        if (kind === 'query' || kind === 'attachment') return true;
        finalizeTrailingTag(this.editor);
        return splitTopBlock(this.editor);
      },
      'Shift-Enter': () => {
        if (controlHasFocus()) return false;
        const target = findTopBlock(this.editor);
        if (target?.node.attrs.kind !== 'code') return false;
        return insertCodeNewline(this.editor);
      },
      Tab: () => {
        if (controlHasFocus()) return false;
        finalizeTrailingTag(this.editor);
        return changeDepth(this.editor, 1);
      },
      'Shift-Tab': () => {
        if (controlHasFocus()) return false;
        finalizeTrailingTag(this.editor);
        return changeDepth(this.editor, -1);
      },
      Backspace: () => {
        if (controlHasFocus()) return false;
        const target = findTopBlock(this.editor);
        if (target?.node.attrs.kind === 'query' || target?.node.attrs.kind === 'attachment') return true;
        return removeEmptyBlock(this.editor);
      },
    };
  },

  addProseMirrorPlugins() {
    return [normalizePlugin, foldPlugin, queryGuardPlugin, dividerInputPlugin];
  },
});

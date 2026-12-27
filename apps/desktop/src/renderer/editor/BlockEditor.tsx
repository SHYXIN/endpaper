import { useEffect } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import type { BlockInput, EditorBlock } from '@endpaper/core';
import { BlockExtension, Doc, TextNode, makeBlockId } from './blockExtension';
import { useI18n } from '../i18n';

function emptyBlock(): EditorBlock {
  return { id: `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, kind: 'paragraph', text: '', tag: null, depth: 0, position: 0 };
}

export function blocksToDoc(blocks: EditorBlock[]) {
  const list = blocks.length > 0 ? blocks : [emptyBlock()];
  return {
    type: 'doc',
    content: list.map((block) => ({
      type: 'block',
      attrs: {
        id: block.id,
        kind: block.kind,
        tag: block.tag,
        depth: block.depth,
        folded: false,
      },
      content: block.text ? [{ type: 'text', text: block.text }] : [],
    })),
  };
}

export function editorToBlocks(editor: any): BlockInput[] {
  const blocks: BlockInput[] = [];
  editor.state.doc.forEach((node: any) => {
    const attrs = node.attrs;
    blocks.push({
      id: attrs.id,
      kind: attrs.kind,
      text: node.textContent,
      tag: attrs.tag,
      depth: Number(attrs.depth) || 0,
    });
  });
  return blocks;
}

function appendBlock(editor: any): void {
  const { state, view } = editor;
  const endPos = state.doc.content.size;
  const node = state.schema.nodes.block.create({
    id: makeBlockId(),
    kind: 'paragraph',
    tag: null,
    depth: 0,
    folded: false,
  });
  const tr = state.tr.insert(endPos, node);
  tr.setSelection(TextSelection.create(tr.doc, endPos + 1));
  view.dispatch(tr);
  view.focus();
}

export function BlockEditor({
  initialBlocks,
  onChange,
}: {
  initialBlocks: EditorBlock[];
  onChange: (blocks: BlockInput[]) => void;
}) {
  const { t } = useI18n();
  const editor = useEditor({
    extensions: [Doc, TextNode, BlockExtension],
    content: blocksToDoc(initialBlocks),
    editorProps: {
      attributes: {
        class: 'endpaper-editor',
        'aria-label': t('Page editor'),
        spellcheck: 'false',
      },
    },
    onUpdate: ({ editor }) => {
      onChange(editorToBlocks(editor));
    },
  });

  useEffect(() => {
    if (!editor) return;
    const handleBlur = () => {
      // Committing the tag on blur is handled by the normalize plugin via this meta flag.
      editor.view.dispatch(editor.state.tr.setMeta('endpaperCommitTags', true));
    };
    editor.on('blur', handleBlur);
    return () => {
      editor.off('blur', handleBlur);
    };
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    editor.view.dom.setAttribute('aria-label', t('Page editor'));
  }, [editor, t]);

  if (!editor) return null;
  return (
    <>
      <EditorContent editor={editor} />
      <button type="button" className="add-block-btn" data-testid="add-block" onClick={() => appendBlock(editor)}>
        {t('＋ Add block')}
      </button>
    </>
  );
}

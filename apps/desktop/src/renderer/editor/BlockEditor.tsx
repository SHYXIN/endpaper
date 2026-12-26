import { useEffect } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import type { BlockInput, EditorBlock } from '@endpaper/core';
import { BlockExtension, Doc, TextNode } from './blockExtension';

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

export function BlockEditor({
  initialBlocks,
  onChange,
}: {
  initialBlocks: EditorBlock[];
  onChange: (blocks: BlockInput[]) => void;
}) {
  const editor = useEditor({
    extensions: [Doc, TextNode, BlockExtension],
    content: blocksToDoc(initialBlocks),
    editorProps: {
      attributes: {
        class: 'endpaper-editor',
        'aria-label': 'Page editor',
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

  if (!editor) return null;
  return <EditorContent editor={editor} />;
}

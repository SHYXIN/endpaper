import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import type { BlockInput, EditorBlock } from '@endpaper/core';
import { BlockExtension, Doc, TextNode } from './blockExtension';
import { EditorContext } from './EditorContext';
import { makeBlockId } from './ids';
import { appendInlineQuery } from './inlineQuery';
import {
  MENTION_MENU_WIDTH,
  MentionMenu,
  MentionNode,
  blockText,
  detectMentionQuery,
  inlineMentionContent,
  insertMention,
  mentionOptions,
  type MentionMenuPosition,
  type MentionMenuState,
  type MentionOption,
} from './MentionExtension';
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
      content:
        block.kind === 'query'
          ? block.text
            ? [{ type: 'text', text: block.text }]
            : []
          : inlineMentionContent(block.text),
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
      text: blockText(node),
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
  const ctx = useContext(EditorContext);
  const [menu, setMenu] = useState<MentionMenuState | null>(null);
  const [menuPosition, setMenuPosition] = useState<MentionMenuPosition | null>(null);
  const menuRef = useRef<MentionMenuState | null>(null);
  const dismissedKeyRef = useRef<string | null>(null);
  const ctxRef = useRef(ctx);
  const keyHandlerRef = useRef<(event: KeyboardEvent) => boolean>(() => false);
  ctxRef.current = ctx;
  menuRef.current = menu;

  const syncMentionMenu = (target: any) => {
    const next = detectMentionQuery(target.state);
    if (!next) {
      dismissedKeyRef.current = null;
      setMenu(null);
      return;
    }
    const key = `${next.from}:${next.query}`;
    if (dismissedKeyRef.current === key) {
      setMenu(null);
      return;
    }
    setMenu((previous) => {
      if (
        previous &&
        previous.from === next.from &&
        previous.to === next.to &&
        previous.query === next.query
      ) {
        return previous;
      }
      return { ...next, activeIndex: 0 };
    });
  };

  const editor = useEditor({
    extensions: [Doc, TextNode, BlockExtension, MentionNode],
    content: blocksToDoc(initialBlocks),
    editorProps: {
      attributes: {
        class: 'endpaper-editor',
        'aria-label': t('Page editor'),
        spellcheck: 'false',
      },
      handleKeyDown: (_view, event) => keyHandlerRef.current(event),
    },
    onUpdate: ({ editor }) => {
      onChange(editorToBlocks(editor));
      syncMentionMenu(editor);
    },
    onSelectionUpdate: ({ editor }) => {
      syncMentionMenu(editor);
    },
  });

  if (editor) {
    keyHandlerRef.current = (event) => {
      const current = menuRef.current;
      if (!current || !editor) return false;
      const detected = detectMentionQuery(editor.state);
      if (!detected) return false;
      const options = mentionOptions(
        detected.query,
        ctxRef.current.pages,
        ctxRef.current.entities,
        ctxRef.current.activePageId,
      );
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissedKeyRef.current = `${detected.from}:${detected.query}`;
        setMenu(null);
        return true;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (options.length === 0) return true;
        const active = Math.min(Math.max(current.activeIndex, 0), options.length - 1);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setMenu({ ...detected, activeIndex: (active + delta + options.length) % options.length });
        return true;
      }
      if (event.key === 'Enter') {
        if (options.length === 0) {
          setMenu(null);
          return false;
        }
        event.preventDefault();
        const active = Math.min(Math.max(current.activeIndex, 0), options.length - 1);
        const option = options[active];
        if (!option) return true;
        insertMention(editor, option, detected.from, detected.to);
        dismissedKeyRef.current = null;
        setMenu(null);
        return true;
      }
      return false;
    };
  }

  const mentionCandidates = menu
    ? mentionOptions(menu.query, ctx.pages, ctx.entities, ctx.activePageId)
    : [];

  const chooseMention = (option: MentionOption) => {
    if (!editor) return;
    const detected = detectMentionQuery(editor.state);
    if (!detected) return;
    insertMention(editor, option, detected.from, detected.to);
    dismissedKeyRef.current = null;
    setMenu(null);
  };

  useLayoutEffect(() => {
    if (!editor || !menu) {
      setMenuPosition(null);
      return;
    }
    const update = () => {
      try {
        const coords = editor.view.coordsAtPos(menu.to);
        const width = Math.min(MENTION_MENU_WIDTH, Math.max(220, window.innerWidth - 16));
        const left = Math.max(8, Math.min(coords.left, window.innerWidth - width - 8));
        const belowTop = coords.bottom + 6;
        const spaceBelow = window.innerHeight - belowTop - 8;
        let top = belowTop;
        let maxHeight = Math.min(280, Math.max(100, spaceBelow));
        if (spaceBelow < 140 && coords.top > 280) {
          maxHeight = Math.min(280, coords.top - 12);
          top = Math.max(8, coords.top - maxHeight - 6);
        }
        setMenuPosition((previous) =>
          previous &&
          previous.top === top &&
          previous.left === left &&
          previous.width === width &&
          previous.maxHeight === maxHeight
            ? previous
            : { top, left, width, maxHeight },
        );
      } catch {
        setMenuPosition(null);
      }
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [editor, menu?.from, menu?.to]);

  useEffect(() => {
    if (!editor) return;
    const handleBlur = () => {
      // Committing the tag on blur is handled by the normalize plugin via this meta flag.
      editor.view.dispatch(editor.state.tr.setMeta('endpaperCommitTags', true));
      setMenu(null);
    };
    const handleFocus = () => {
      syncMentionMenu(editor);
    };
    editor.on('blur', handleBlur);
    editor.on('focus', handleFocus);
    return () => {
      editor.off('blur', handleBlur);
      editor.off('focus', handleFocus);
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
      {menu ? (
        <MentionMenu
          menu={menu}
          options={mentionCandidates}
          position={menuPosition}
          onChoose={chooseMention}
          onHover={(index) => {
            setMenu((previous) =>
              previous && previous.activeIndex !== index ? { ...previous, activeIndex: index } : previous,
            );
          }}
        />
      ) : null}
      <div className="add-actions">
        <button type="button" className="add-block-btn" data-testid="add-block" onClick={() => appendBlock(editor)}>
          {t('＋ Add block')}
        </button>
        <button
          type="button"
          className="add-block-btn add-query-btn"
          data-testid="add-query"
          disabled={ctx.tags.length === 0}
          title={
            ctx.tags.length === 0
              ? t('Add a tag first to insert an inline view')
              : t('Insert an inline view of tagged entities')
          }
          onClick={() => {
            const tag = ctx.tags[0]?.name;
            if (tag) appendInlineQuery(editor, tag);
          }}
        >
          {t('＋ Inline view')}
        </button>
      </div>
    </>
  );
}

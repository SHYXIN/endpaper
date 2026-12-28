import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import type { AttachmentSpec, BlockInput, EditorBlock } from '@endpaper/core';
import { cleanLinkLabel, normalizeLinkUrl } from '@endpaper/core/links';
import {
  DEFAULT_ATTACHMENT_MIME_TYPE,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
} from '@endpaper/core/attachments';
import { BlockExtension, Doc, TextNode } from './blockExtension';
import { EditorContext } from './EditorContext';
import { BlockChromeContext } from './BlockChrome';
import { LinkExtension } from './LinkExtension';
import { makeBlockId } from './ids';
import { appendInlineQuery } from './inlineQuery';
import { appendAttachment } from './attachment';
import { canDropBlock, deleteBlocksByIds, reorderBlockSubtree, subtreeEnd, topBlockEntries } from './blockActions';
import {
  MENTION_MENU_WIDTH,
  MentionMenu,
  MentionNode,
  blockText,
  detectMentionQuery,
  inlineRichContent,
  insertMention,
  mentionOptions,
  plainTextContent,
  type MentionMenuPosition,
  type MentionMenuState,
  type MentionOption,
} from './MentionExtension';
import { useI18n } from '../i18n';

function emptyBlock(): EditorBlock {
  return { id: `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, kind: 'paragraph', text: '', tag: null, depth: 0, position: 0 };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

export function blocksToDoc(blocks: EditorBlock[]) {
  const list = blocks.length > 0 ? blocks : [emptyBlock()];
  return {
    type: 'doc',
    content: list.map((block) => {
      let content: any[];
      if (block.kind === 'query' || block.kind === 'attachment') {
        content = block.text ? [{ type: 'text', text: block.text }] : [];
      } else if (block.kind === 'code') {
        content = plainTextContent(block.text);
      } else if (block.kind === 'divider') {
        content = [];
      } else {
        content = inlineRichContent(block.text);
      }
      return {
        type: 'block',
        attrs: {
          id: block.id,
          kind: block.kind,
          tag: block.tag,
          depth: block.depth,
          folded: false,
        },
        content,
      };
    }),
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

interface DomDragHandlers {
  dragover: (event: DragEvent) => boolean;
  dragleave: (event: DragEvent) => boolean;
  drop: (event: DragEvent) => boolean;
}

function blockElementFromEvent(event: DragEvent): HTMLElement | null {
  const target = event.target as Element | null;
  return (target?.closest?.('.blk[data-id]') as HTMLElement | null) ?? null;
}

function dropPositionFor(event: DragEvent, blockEl: HTMLElement): 'before' | 'after' {
  const rect = blockEl.getBoundingClientRect();
  return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
}

export function BlockEditor({
  initialBlocks,
  onChange,
}: {
  initialBlocks: EditorBlock[];
  onChange: (blocks: BlockInput[]) => void;
}) {
  const { t, tc } = useI18n();
  const ctx = useContext(EditorContext);
  const [menu, setMenu] = useState<MentionMenuState | null>(null);
  const [menuPosition, setMenuPosition] = useState<MentionMenuPosition | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [selectedBlockIds, setSelectedBlockIds] = useState<Set<string>>(() => new Set());
  const [linkFormOpen, setLinkFormOpen] = useState(false);
  const [linkText, setLinkText] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<MentionMenuState | null>(null);
  const dismissedKeyRef = useRef<string | null>(null);
  const ctxRef = useRef(ctx);
  const keyHandlerRef = useRef<(event: KeyboardEvent) => boolean>(() => false);
  const editorRef = useRef<any>(null);
  const draggedBlockIdRef = useRef<string | null>(null);
  const dropIndicatorRef = useRef<HTMLElement | null>(null);
  const domHandlersRef = useRef<DomDragHandlers>({
    dragover: () => false,
    dragleave: () => false,
    drop: () => false,
  });
  ctxRef.current = ctx;
  menuRef.current = menu;

  const clearDropIndicator = () => {
    const indicator = dropIndicatorRef.current;
    if (indicator) indicator.classList.remove('is-drop-before', 'is-drop-after');
    dropIndicatorRef.current = null;
  };

  const beginBlockDrag = (id: string, event: ReactDragEvent<HTMLElement>) => {
    draggedBlockIdRef.current = id;
    const transfer = event.dataTransfer;
    if (transfer) {
      transfer.effectAllowed = 'move';
      transfer.setData('application/x-endpaper-block', id);
      transfer.setData('text/plain', id);
    }
  };

  const endBlockDrag = () => {
    clearDropIndicator();
    draggedBlockIdRef.current = null;
  };

  const toggleBlockSelection = (id: string) => {
    setSelectedBlockIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const pruneSelectedBlocks = (target: any) => {
    setSelectedBlockIds((previous) => {
      if (previous.size === 0) return previous;
      const present = new Set<string>();
      target.state.doc.forEach((node: any) => present.add(String(node.attrs.id)));
      let changed = false;
      const next = new Set<string>();
      for (const id of previous) {
        if (present.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  };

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
    extensions: [Doc, TextNode, BlockExtension, MentionNode, LinkExtension],
    content: blocksToDoc(initialBlocks),
    editorProps: {
      attributes: {
        class: 'endpaper-editor',
        'aria-label': t('Page editor'),
        spellcheck: 'false',
      },
      handleKeyDown: (_view, event) => keyHandlerRef.current(event),
      handleClick: (view, pos, event) => {
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest?.('a.text-link[data-link]') as HTMLAnchorElement | null;
        if (!anchor) return false;
        event.preventDefault();
        event.stopPropagation();
        const href = anchor.getAttribute('href') ?? '';
        ctxRef.current.onOpenLink(href);
        return true;
      },
      handleDOMEvents: {
        dragover: (_view, event) => domHandlersRef.current.dragover(event as DragEvent),
        dragleave: (_view, event) => domHandlersRef.current.dragleave(event as DragEvent),
        drop: (_view, event) => domHandlersRef.current.drop(event as DragEvent),
      },
    },
    onUpdate: ({ editor: current }) => {
      onChange(editorToBlocks(current));
      syncMentionMenu(current);
      pruneSelectedBlocks(current);
    },
    onSelectionUpdate: ({ editor: current }) => {
      syncMentionMenu(current);
    },
  });
  editorRef.current = editor;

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

    const showDropIndicator = (targetId: string, position: 'before' | 'after') => {
      const current = editorRef.current;
      if (!current) return;
      const entries = topBlockEntries(current.state.doc);
      const index = entries.findIndex((entry) => entry.id === targetId);
      if (index < 0) return;
      const hostId = position === 'after' ? entries[subtreeEnd(entries, index) - 1].id : targetId;
      const host = document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(`block-${hostId}`)}"]`);
      if (!host) return;
      if (dropIndicatorRef.current && dropIndicatorRef.current !== host) clearDropIndicator();
      dropIndicatorRef.current = host;
      host.classList.remove('is-drop-before', 'is-drop-after');
      host.classList.add(position === 'before' ? 'is-drop-before' : 'is-drop-after');
    };

    domHandlersRef.current = {
      dragover: (event) => {
        const draggedId = draggedBlockIdRef.current;
        if (!draggedId) return false;
        const blockEl = blockElementFromEvent(event);
        const targetId = blockEl?.getAttribute('data-id') ?? '';
        const current = editorRef.current;
        if (!current || !blockEl || !targetId || !canDropBlock(current.state.doc, draggedId, targetId)) {
          clearDropIndicator();
          return false;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        showDropIndicator(targetId, dropPositionFor(event, blockEl));
        return true;
      },
      dragleave: (event) => {
        const blockEl = blockElementFromEvent(event);
        const related = event.relatedTarget as Node | null;
        if (!blockEl || !related || !blockEl.contains(related)) clearDropIndicator();
        return false;
      },
      drop: (event) => {
        const current = editorRef.current;
        const draggedId =
          draggedBlockIdRef.current || event.dataTransfer?.getData('application/x-endpaper-block') || '';
        const blockEl = blockElementFromEvent(event);
        const targetId = blockEl?.getAttribute('data-id') ?? '';
        clearDropIndicator();
        draggedBlockIdRef.current = null;
        if (!draggedId) return false;
        // Consume an Endpaper block drag even when the target is invalid so
        // ProseMirror's generic drop handler cannot insert the dragged text.
        event.preventDefault();
        if (!current || !blockEl || !targetId) return true;
        if (!canDropBlock(current.state.doc, draggedId, targetId)) return true;
        const moved = reorderBlockSubtree(current, draggedId, targetId, dropPositionFor(event, blockEl));
        if (moved) current.view.focus();
        return true;
      },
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

  const attachFile = async (file: File) => {
    if (!editor) return;
    setAttachError(null);
    const fileName = file.name.trim();
    if (fileName.length === 0 || fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH) {
      setAttachError(t('The file name must be 1 to 200 characters.'));
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setAttachError(t('File is too large. The limit is 5 MB.'));
      return;
    }
    setAttaching(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        setAttachError(t('File is too large. The limit is 5 MB.'));
        return;
      }
      const spec: AttachmentSpec = {
        version: 1,
        fileName,
        mimeType: file.type.trim() || DEFAULT_ATTACHMENT_MIME_TYPE,
        data: bytesToBase64(bytes),
      };
      appendAttachment(editor, spec);
    } catch {
      setAttachError(t('Could not read the file.'));
    } finally {
      setAttaching(false);
    }
  };

  const linkBlockError = (): string | null => {
    if (!editor) return null;
    const { $from } = editor.state.selection;
    if ($from.depth < 1 || $from.node(1).type.name !== 'block') return null;
    const kind = $from.node(1).attrs.kind;
    if (kind === 'code' || kind === 'divider') return t('Links cannot be added to code or divider blocks.');
    if (kind === 'query' || kind === 'attachment') return t('Links cannot be added to this block.');
    return null;
  };

  const openLinkForm = () => {
    if (!editor) return;
    const { state } = editor;
    const selection = state.selection;
    const blockError = linkBlockError();
    let error = blockError;
    if (!error && !selection.empty && !selection.$from.sameParent(selection.$to)) {
      error = t('Select text within one block to add a link.');
    }
    const selectedText = selection.empty ? '' : state.doc.textBetween(selection.from, selection.to, '\n');
    setLinkText(cleanLinkLabel(selectedText));
    setLinkUrl('');
    setLinkError(error);
    setLinkFormOpen(true);
  };

  const cancelLinkForm = () => {
    setLinkFormOpen(false);
    setLinkText('');
    setLinkUrl('');
    setLinkError(null);
    editor?.view.focus();
  };

  const submitLink = () => {
    if (!editor) return;
    const label = cleanLinkLabel(linkText);
    const href = normalizeLinkUrl(linkUrl);
    if (!label) {
      setLinkError(t('Enter link text.'));
      return;
    }
    if (!href) {
      setLinkError(t('Enter a valid http or https URL.'));
      return;
    }
    const blockError = linkBlockError();
    if (blockError) {
      setLinkError(blockError);
      return;
    }
    const { state, view } = editor;
    const selection = state.selection;
    if (!selection.empty && !selection.$from.sameParent(selection.$to)) {
      setLinkError(t('Select text within one block to add a link.'));
      return;
    }
    const markType = state.schema.marks.link;
    if (!markType) return;
    const mark = markType.create({ href });
    const { from, to, empty } = selection;
    const tr = state.tr;
    if (empty) {
      const node = state.schema.text(label, [mark]);
      tr.replaceWith(from, to, node);
      tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
    } else {
      const selected = state.doc.textBetween(from, to, '\n');
      if (cleanLinkLabel(selected) === label) {
        tr.addMark(from, to, mark);
      } else {
        const node = state.schema.text(label, [mark]);
        tr.replaceWith(from, to, node);
        tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
      }
    }
    view.dispatch(tr);
    setLinkFormOpen(false);
    setLinkText('');
    setLinkUrl('');
    setLinkError(null);
    view.focus();
  };

  const deleteSelectedBlocks = () => {
    if (!editor || selectedBlockIds.size === 0) return;
    const removed = deleteBlocksByIds(editor, selectedBlockIds);
    setSelectedBlockIds(new Set());
    if (removed) editor.view.focus();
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
      <BlockChromeContext.Provider
        value={{
          selectedBlockIds,
          onToggleBlockSelection: toggleBlockSelection,
          onBlockDragStart: beginBlockDrag,
          onBlockDragEnd: endBlockDrag,
        }}
      >
        <EditorContent editor={editor} />
      </BlockChromeContext.Provider>
      {selectedBlockIds.size > 0 ? (
        <div
          className="block-selection-bar"
          data-testid="block-selection-bar"
          role="region"
          aria-label={t('Block selection')}
        >
          <span className="block-selection-count" data-testid="block-selection-count">
            {t('{count} selected', { count: selectedBlockIds.size })}
          </span>
          <div className="block-selection-actions">
            <button
              type="button"
              className="btn-small danger"
              data-testid="delete-selected-blocks"
              onClick={deleteSelectedBlocks}
            >
              {t('Delete selected')}
            </button>
            <button
              type="button"
              className="btn-small"
              data-testid="clear-block-selection"
              onClick={() => setSelectedBlockIds(new Set())}
            >
              {t('Clear selection')}
            </button>
          </div>
        </div>
      ) : null}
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
        <input
          ref={fileInputRef}
          type="file"
          className="attach-file-input"
          data-testid="attach-file-input"
          aria-label={t('Attach a file to this page')}
          tabIndex={-1}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void attachFile(file);
          }}
        />
        <button
          type="button"
          className="add-block-btn add-attachment-btn"
          data-testid="attach-file-button"
          disabled={attaching}
          title={t('Attach a file to this page')}
          onClick={() => fileInputRef.current?.click()}
        >
          {t('＋ Attach file')}
        </button>
        <button
          type="button"
          className="add-block-btn add-link-btn"
          data-testid="insert-link"
          aria-expanded={linkFormOpen}
          title={t('Insert a link')}
          onClick={openLinkForm}
        >
          {t('＋ Link')}
        </button>
      </div>
      {linkFormOpen ? (
        <form
          className="link-form"
          id="editor-link-form"
          data-testid="link-form"
          onSubmit={(event) => {
            event.preventDefault();
            submitLink();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              cancelLinkForm();
            }
          }}
        >
          <div className="link-form-grid">
            <label className="link-field">
              <span className="field-label">{t('Link text')}</span>
              <input
                type="text"
                data-testid="link-text-input"
                aria-label={t('Link text')}
                autoComplete="off"
                autoFocus={linkText.trim().length === 0}
                value={linkText}
                onChange={(event) => {
                  setLinkText(event.target.value);
                  if (linkError) setLinkError(null);
                }}
              />
            </label>
            <label className="link-field">
              <span className="field-label">{t('URL')}</span>
              <input
                type="text"
                data-testid="link-url-input"
                aria-label={t('URL')}
                autoComplete="off"
                autoFocus={linkText.trim().length > 0}
                value={linkUrl}
                onChange={(event) => {
                  setLinkUrl(event.target.value);
                  if (linkError) setLinkError(null);
                }}
              />
            </label>
          </div>
          {linkError ? (
            <p className="link-error" role="alert" data-testid="link-error">
              {linkError}
            </p>
          ) : null}
          <div className="link-form-actions">
            <button type="button" className="btn-small" data-testid="link-cancel" onClick={cancelLinkForm}>
              {t('Cancel')}
            </button>
            <button type="submit" className="btn-small primary" data-testid="link-submit">
              {t('Insert')}
            </button>
          </div>
        </form>
      ) : null}
      {attachError ? (
        <p className="attachment-error" role="alert" data-testid="attachment-error">
          {tc(attachError)}
        </p>
      ) : null}
    </>
  );
}

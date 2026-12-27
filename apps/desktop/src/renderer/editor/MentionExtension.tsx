import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { useContext } from 'react';
import type { EditorState } from '@tiptap/pm/state';
import { TextSelection } from '@tiptap/pm/state';
import type { EntityRecord, PageInfo } from '@endpaper/core';
import {
  isMentionKind,
  mentionToken,
  splitMentions,
  type MentionKind,
  type MentionRef,
} from '@endpaper/core/mentions';
import { isHttpLinkUrl, linkMarkdown, splitLinks } from '@endpaper/core/links';
import { useI18n } from '../i18n';
import { tagAppearance } from '../tagAppearance';
import { EditorContext } from './EditorContext';
import { TEXT_LINK_MARK } from './LinkExtension';

export interface MentionQuery {
  query: string;
  from: number;
  to: number;
}

export interface MentionMenuState extends MentionQuery {
  activeIndex: number;
}

export interface MentionOption {
  kind: MentionKind;
  id: string;
  label: string;
  tag?: string;
}

export interface MentionMenuPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

export const MENTION_MENU_WIDTH = 340;
export const MAX_MENTION_OPTIONS = 24;

function MentionView({ node, selected }: NodeViewProps) {
  const ctx = useContext(EditorContext);
  const { t } = useI18n();
  const attrs = node.attrs as { kind: MentionKind; id: string };
  let label = '';
  if (attrs.kind === 'page') label = ctx.pages.find((page) => page.id === attrs.id)?.title ?? '';
  else if (attrs.kind === 'entity') label = ctx.entities.get(attrs.id)?.name ?? '';
  const exists = label !== '';
  const display = exists ? label : attrs.kind === 'page' ? t('Missing page') : t('Missing entity');
  return (
    <NodeViewWrapper
      as="span"
      className={`mention-node${selected ? ' is-selected' : ''}${exists ? '' : ' is-missing'}`}
      contentEditable={false}
      data-mention-kind={attrs.kind}
      data-mention-id={attrs.id}
    >
      <button
        type="button"
        className={`mention-pill${exists ? '' : ' is-missing'}`}
        data-testid={`mention-${attrs.kind}-${attrs.id}`}
        data-mention-kind={attrs.kind}
        data-mention-id={attrs.id}
        title={t('Open {label}', { label: `@${display}` })}
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          ctx.onOpenMention(attrs.kind, attrs.id);
        }}
      >
        @{display}
      </button>
    </NodeViewWrapper>
  );
}

export const MentionNode = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      kind: { default: null },
      id: { default: null },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-mention-kind][data-mention-id]',
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const kind = el.getAttribute('data-mention-kind');
          const id = el.getAttribute('data-mention-id');
          if (!isMentionKind(kind) || !id || /\s|\]/.test(id)) return false;
          return { kind, id };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const kind = isMentionKind(node.attrs.kind) ? node.attrs.kind : 'page';
    const id = String(node.attrs.id ?? '');
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'mention-node',
        'data-mention-kind': kind,
        'data-mention-id': id,
      }),
      `@${id}`,
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MentionView);
  },
});

export function blockText(node: any): string {
  let text = '';
  let buffer = '';
  let bufferHref: string | null = null;
  const flush = () => {
    if (!buffer) return;
    text += bufferHref === null ? buffer : linkMarkdown(buffer, bufferHref);
    buffer = '';
    bufferHref = null;
  };
  node.forEach((child: any) => {
    if (child.type.name === 'mention') {
      flush();
      text += mentionToken(child.attrs.kind, child.attrs.id);
    } else if (child.isText) {
      const link = child.marks?.find((mark: any) => mark.type.name === TEXT_LINK_MARK);
      const rawHref: unknown = link ? link.attrs.href : null;
      const href = typeof rawHref === 'string' && isHttpLinkUrl(rawHref) ? rawHref : null;
      if (href !== bufferHref) {
        flush();
        bufferHref = href;
      }
      buffer += child.text ?? '';
    } else {
      flush();
      text += child.textContent ?? '';
    }
  });
  flush();
  return text;
}

/**
 * Stored block text holds mention tokens and Markdown links. Mentions split
 * first, so a token is never read as a link label. Escaped brackets in link
 * labels keep mention-like label text out of the mention parser.
 */
export function inlineRichContent(text: string): any[] {
  const content: any[] = [];
  for (const part of splitMentions(text)) {
    if (part.type === 'mention') {
      content.push({ type: 'mention', attrs: { kind: part.kind, id: part.id } });
      continue;
    }
    for (const piece of splitLinks(part.text)) {
      if (piece.type === 'text') {
        if (piece.text) content.push({ type: 'text', text: piece.text });
      } else if (piece.label) {
        content.push({
          type: 'text',
          text: piece.label,
          marks: [{ type: TEXT_LINK_MARK, attrs: { href: piece.url } }],
        });
      }
    }
  }
  return content;
}

export function inlineMentionContent(text: string): any[] {
  return inlineRichContent(text);
}

export function plainTextContent(text: string): any[] {
  return text ? [{ type: 'text', text }] : [];
}

/**
 * Typing @ leaves a plain-text query ending at the caret. A mention atom
 * between the @ and the caret closes the query so the menu never reopens
 * from inside an inserted pill.
 */
export function detectMentionQuery(state: EditorState): MentionQuery | null {
  const selection = state.selection;
  if (!selection.empty) return null;
  const $from = selection.$from;
  if ($from.depth !== 1 || $from.parent.type.name !== 'block') return null;
  if (['query', 'attachment', 'code', 'divider'].includes($from.parent.attrs.kind)) return null;
  const limit = $from.parentOffset;
  const segments: Array<{ type: 'text'; text: string; start: number } | { type: 'other' }> = [];
  $from.parent.forEach((child, offset) => {
    if (offset >= limit) return;
    if (child.isText) {
      const length = Math.min(child.nodeSize, limit - offset);
      segments.push({ type: 'text', text: child.text?.slice(0, length) ?? '', start: offset });
    } else {
      segments.push({ type: 'other' });
    }
  });
  let suffix = '';
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment.type === 'other') return null;
    const at = segment.text.lastIndexOf('@');
    if (at >= 0) {
      return {
        query: segment.text.slice(at + 1) + suffix,
        from: $from.start() + segment.start + at,
        to: selection.from,
      };
    }
    suffix = segment.text + suffix;
  }
  return null;
}

export function mentionOptions(
  query: string,
  pages: PageInfo[],
  entities: Map<string, EntityRecord>,
  activePageId: string | null,
): MentionOption[] {
  const needle = query.trim().toLowerCase();
  const matches = (label: string) => label.toLowerCase().includes(needle);
  const options: MentionOption[] = [];
  for (const page of pages) {
    if (page.id === activePageId || !matches(page.title)) continue;
    options.push({ kind: 'page', id: page.id, label: page.title });
  }
  for (const entity of entities.values()) {
    if (!matches(entity.name)) continue;
    options.push({ kind: 'entity', id: entity.id, label: entity.name, tag: entity.tag });
  }
  return options.slice(0, MAX_MENTION_OPTIONS);
}

export function insertMention(editor: any, ref: MentionRef, from: number, to: number): void {
  const node = editor.state.schema.nodes.mention.create({ kind: ref.kind, id: ref.id });
  const tr = editor.state.tr.replaceWith(from, to, node);
  tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
  tr.scrollIntoView();
  editor.view.dispatch(tr);
  editor.view.focus();
}

export function MentionMenu({
  menu,
  options,
  position,
  onChoose,
  onHover,
}: {
  menu: MentionMenuState;
  options: MentionOption[];
  position: MentionMenuPosition | null;
  onChoose: (option: MentionOption) => void;
  onHover: (index: number) => void;
}) {
  const { t } = useI18n();
  const ctx = useContext(EditorContext);
  if (!position) return null;
  const active = options.length > 0 ? Math.min(Math.max(menu.activeIndex, 0), options.length - 1) : -1;
  return (
    <div
      className="mention-menu"
      data-testid="mention-menu"
      role="listbox"
      aria-label={t('Mention suggestions')}
      style={{ top: position.top, left: position.left, width: position.width, maxHeight: position.maxHeight }}
    >
      {options.length === 0 ? (
        <p className="mention-menu-empty" data-testid="mention-menu-empty" role="status">
          {t('No matching pages or entities.')}
        </p>
      ) : (
        options.map((option, index) => {
          const tagSchema = option.tag ? ctx.tags.find((tag) => tag.name === option.tag) : undefined;
          const appearance = tagAppearance(tagSchema);
          return (
            <button
            key={`${option.kind}-${option.id}`}
            id={`mention-option-${option.kind}-${option.id}`}
            type="button"
            role="option"
            aria-selected={index === active}
            className={`mention-option${index === active ? ' is-active' : ''}`}
            data-testid={`mention-option-${option.kind}-${option.id}`}
            title={t('Insert @{label}', { label: option.label })}
            onMouseEnter={() => onHover(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChoose(option)}
          >
            <span className="mention-option-kind">{t(option.kind === 'page' ? 'Page' : 'Entity')}</span>
            <span className="mention-option-label">@{option.label}</span>
            {option.tag ? (
              <span className="mention-option-tag">
                <span className="mini-tag tag-tint" data-color={appearance.color}>
                  #{option.tag}
                </span>
              </span>
            ) : null}
            </button>
          );
        })
      )}
    </div>
  );
}

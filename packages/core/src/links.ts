import type { TextLink, TextLinkPart } from './types.js';

export type { TextLink, TextLinkPart } from './types.js';

export const MAX_TEXT_LINK_URL_LENGTH = 2048;

const LINK_PATTERN = /(?<!\\)\[((?:\\.|[^\[\]\\\n])+)\]\((https?:\/\/[^\s)\n]+)\)/gi;
const ESCAPED_LABEL_CHAR = /\\([\\\[\]])/g;

/** True for a trimmed absolute http or https URL. */
export function isHttpLinkUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw || raw.length > MAX_TEXT_LINK_URL_LENGTH) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate a URL at the UI and IPC boundary. Only absolute http and https
 * URLs pass. Parentheses and square brackets are percent-encoded so the
 * result can sit inside Markdown `[label](url)` text without needing escapes.
 */
export function normalizeLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_TEXT_LINK_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const href = parsed.href;
  if (href.length > MAX_TEXT_LINK_URL_LENGTH) return null;
  return href.replace(/[()[\]{}]/g, (char) => {
    switch (char) {
      case '(':
        return '%28';
      case ')':
        return '%29';
      case '[':
        return '%5B';
      case ']':
        return '%5D';
      case '{':
        return '%7B';
      default:
        return '%7D';
    }
  });
}

/** Collapse line breaks to spaces for one-line Markdown link labels. */
export function cleanLinkLabel(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .trim();
}

function escapeLinkLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function unescapeLinkLabel(label: string): string {
  return label.replace(ESCAPED_LABEL_CHAR, '$1');
}

/** Markdown storage form for one inline link. */
export function linkMarkdown(label: string, url: string): string {
  const safeLabel = escapeLinkLabel(cleanLinkLabel(label));
  return `[${safeLabel}](${url})`;
}

/** Split plain text into text and inline link parts. Mentions are not handled here. */
export function splitLinks(text: string): TextLinkPart[] {
  const source = String(text ?? '');
  const parts: TextLinkPart[] = [];
  let last = 0;
  for (const match of source.matchAll(LINK_PATTERN)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ type: 'text', text: source.slice(last, index) });
    const url = match[2];
    if (normalizeLinkUrl(url) === null) {
      parts.push({ type: 'text', text: match[0] });
    } else {
      parts.push({ type: 'link', label: unescapeLinkLabel(match[1]), url });
    }
    last = index + match[0].length;
  }
  if (last < source.length) parts.push({ type: 'text', text: source.slice(last) });
  return parts;
}

export function parseLinks(text: string): TextLink[] {
  return splitLinks(text)
    .filter((part): part is Extract<TextLinkPart, { type: 'link' }> => part.type === 'link')
    .map(({ label, url }) => ({ label, url }));
}

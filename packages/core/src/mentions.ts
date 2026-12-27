export type MentionKind = 'page' | 'entity';

export interface MentionRef {
  kind: MentionKind;
  id: string;
}

export interface OutgoingLink extends MentionRef {
  label: string;
  exists: boolean;
}

export interface Backlink {
  blockId: string;
  pageId: string;
  pageTitle: string;
  snippet: string;
}

export interface PageLinks {
  outgoing: OutgoingLink[];
  backlinks: Backlink[];
}

export type MentionPart =
  | { type: 'text'; text: string }
  | ({ type: 'mention' } & MentionRef);

const MENTION_TOKEN_PATTERN = /@\[(page|entity):([^\s\]]+)\]/g;
const MENTION_ID_PATTERN = /^[^\s\]]+$/u;

export function isMentionKind(value: unknown): value is MentionKind {
  return value === 'page' || value === 'entity';
}

export function isValidMentionId(value: unknown): value is string {
  return typeof value === 'string' && MENTION_ID_PATTERN.test(value);
}

export function mentionToken(kind: MentionKind, id: string): string {
  if (!isMentionKind(kind)) throw new Error(`Unknown mention kind: ${String(kind)}`);
  if (!isValidMentionId(id)) throw new Error('Mention id must be non-empty and contain no whitespace or "]"');
  return `@[${kind}:${id}]`;
}

export function splitMentions(text: string): MentionPart[] {
  const source = String(text ?? '');
  const parts: MentionPart[] = [];
  let last = 0;
  for (const match of source.matchAll(MENTION_TOKEN_PATTERN)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ type: 'text', text: source.slice(last, index) });
    parts.push({ type: 'mention', kind: match[1] as MentionKind, id: match[2] });
    last = index + match[0].length;
  }
  if (last < source.length) parts.push({ type: 'text', text: source.slice(last) });
  return parts;
}

export function parseMentions(text: string): MentionRef[] {
  return splitMentions(text)
    .filter((part): part is Extract<MentionPart, { type: 'mention' }> => part.type === 'mention')
    .map(({ kind, id }) => ({ kind, id }));
}

export function renderMentions(text: string, labelFor: (ref: MentionRef) => string | undefined): string {
  return splitMentions(text)
    .map((part) => (part.type === 'text' ? part.text : `@${labelFor(part) ?? part.id}`))
    .join('');
}

export function stripMentions(text: string): string {
  return splitMentions(text)
    .filter((part): part is Extract<MentionPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

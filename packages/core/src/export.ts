import type {
  Comment,
  EditorBlock,
  EntityRecord,
  PageInfo,
  SavedView,
  StoredTrashEntry,
  SyncSnapshotBlob,
  TagSchema,
} from './types.js';
import { parseInlineQuery } from './inline-query.js';
import { parseAttachment } from './attachments.js';
import { renderMentions } from './mentions.js';

export interface ExportSnapshot {
  exportedAt: string;
  tags: TagSchema[];
  pages: PageInfo[];
  blocksByPage: Record<string, EditorBlock[]>;
  entities: EntityRecord[];
  /** Page comments. Markdown export skips them; JSON export keeps them. */
  comments?: Comment[];
  /** Saved views. Markdown export skips them; JSON export keeps them in camelCase. */
  savedViews?: SavedView[];
  /** Attachment blob store. Markdown writes only the attachment name; JSON keeps the bytes. */
  blobs?: SyncSnapshotBlob[];
  /** Deleted-page snapshots. JSON keeps them in camelCase; Markdown omits them. */
  trash?: StoredTrashEntry[];
}

function fieldSummary(
  entity: EntityRecord | undefined,
  tag: TagSchema | undefined,
  entityNames?: Map<string, string>,
): string {
  if (!entity) return '';
  const defs = tag?.fields ?? [];
  const parts = defs
    .filter(
      (def) =>
        entity.fields[def.key] !== undefined &&
        entity.fields[def.key] !== null &&
        entity.fields[def.key] !== '',
    )
    .map((def) => {
      const value = entity.fields[def.key];
      const shown =
        def.type === 'relation' && typeof value === 'string' && value !== ''
          ? (entityNames?.get(value) ?? value)
          : String(value);
      return `${def.label}: ${shown}`;
    });
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

function inlineQuerySummary(text: string): string {
  const spec = parseInlineQuery(text);
  if (!spec) return 'Inline query (invalid)';
  const filter = spec.filter.trim() === '' ? '(none)' : JSON.stringify(spec.filter);
  return `Inline query · #${spec.tag} · filter ${filter} · sort ${spec.sort} ${spec.direction} · limit ${spec.limit}`;
}

function codeFence(text: string): string {
  let longest = 0;
  let current = 0;
  for (const char of text) {
    if (char === '`') {
      current += 1;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

export function exportMarkdown(snapshot: ExportSnapshot): string {
  const tagBySlug = new Map(snapshot.tags.map((t) => [t.name, t]));
  const entityById = new Map(snapshot.entities.map((e) => [e.id, e]));
  const entityNames = new Map(snapshot.entities.map((e) => [e.id, e.name]));
  const pageTitles = new Map(snapshot.pages.map((page) => [page.id, page.title]));
  const readable = (text: string) =>
    renderMentions(text, (ref) => (ref.kind === 'page' ? pageTitles.get(ref.id) : entityById.get(ref.id)?.name));
  const lines: string[] = [];
  for (const page of snapshot.pages) {
    const blocks = snapshot.blocksByPage[page.id] ?? [];
    lines.push(`# ${page.title}`);
    lines.push('');
    for (const block of blocks) {
      const indent = '  '.repeat(block.depth);
      if (block.kind === 'attachment') {
        const spec = parseAttachment(block.text);
        lines.push(`${indent}Attachment: ${spec ? spec.fileName : '(invalid attachment)'}`);
        lines.push('');
        continue;
      }
      if (block.kind === 'divider') {
        lines.push(`${indent}---`);
        lines.push('');
        continue;
      }
      if (block.kind === 'code') {
        const fence = codeFence(block.text);
        lines.push(`${indent}${fence}`);
        for (const line of block.text.split('\n')) lines.push(`${indent}${line}`);
        lines.push(`${indent}${fence}`);
        lines.push('');
        continue;
      }
      const entity = block.tag ? entityById.get(block.id) : undefined;
      const text = block.kind === 'query' ? block.text : readable(block.text);
      const tagSuffix = block.tag
        ? ` #${block.tag}${fieldSummary(entity, tagBySlug.get(block.tag), entityNames)}`
        : '';
      if (block.kind === 'query') {
        lines.push(`${indent}> ${readable(inlineQuerySummary(block.text))}`);
      } else if (block.kind === 'heading') {
        lines.push(`${indent}## ${text}`);
      } else if (block.kind === 'paragraph') {
        lines.push(`${indent}${text}${tagSuffix}`);
      } else if (block.kind === 'quote') {
        const quoted = text.split('\n').map((line) => `> ${line}`).join(`\n${indent}`);
        lines.push(`${indent}${quoted}${tagSuffix}`);
      } else if (block.kind === 'task') {
        const done = entity?.fields.status === 'Done' ? 'x' : ' ';
        lines.push(`${indent}- [${done}] ${text}${tagSuffix}`);
      } else {
        lines.push(`${indent}- ${text}${tagSuffix}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export function exportJson(snapshot: ExportSnapshot & { opLog?: unknown[]; connections?: unknown[] }): string {
  return JSON.stringify(
    {
      format: 'endpaper-notebook',
      version: 1,
      exportedAt: snapshot.exportedAt,
      tags: snapshot.tags,
      pages: snapshot.pages.map((page) => ({
        id: page.id,
        title: page.title,
        parentId: page.parentId,
        blocks: snapshot.blocksByPage[page.id] ?? [],
      })),
      entities: snapshot.entities,
      opLog: snapshot.opLog ?? [],
      connections: snapshot.connections ?? [],
      comments: snapshot.comments ?? [],
      savedViews: snapshot.savedViews ?? [],
      blobs: snapshot.blobs ?? [],
      trash: snapshot.trash ?? [],
    },
    null,
    2,
  );
}

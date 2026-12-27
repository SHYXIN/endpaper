import type { FieldDef, SyncSnapshotData, TagSchema } from '@endpaper/core';
import { attachmentByteLength, parseAttachment } from '@endpaper/core/attachments';
import { deriveComputedFields } from '@endpaper/core/computed';
import { parseInlineQuery } from '@endpaper/core/inline-query';
import { splitLinks } from '@endpaper/core/links';
import { splitMentions } from '@endpaper/core/mentions';
import { decryptSnapshotInBrowser, deriveSyncKeyBytes } from './crypto.js';

type Snapshot = SyncSnapshotData;
type SnapshotBlock = Snapshot['blocks'][number];
type SnapshotEntity = Snapshot['entities'][number];
type SnapshotPage = Snapshot['pages'][number];
type PageComment = Snapshot['comments'][number];
type View = 'document' | 'data';
type SearchKind = 'page' | 'entity' | 'block';

interface SearchHit {
  kind: SearchKind;
  id: string;
  pageId: string;
  pageTitle: string;
  title: string;
  snippet: string;
}

interface NotebookIndex {
  blocksById: Map<string, SnapshotBlock>;
  entitiesById: Map<string, SnapshotEntity>;
  tagsByName: Map<string, TagSchema>;
  pagesById: Map<string, SnapshotPage>;
  childrenByParent: Map<string, SnapshotBlock[]>;
  computed: Map<string, Record<string, number | null>>;
  pageOfBlock: Map<string, string>;
}

interface WebState {
  serverUrl: string;
  notebookId: string;
  token: string;
  key: Uint8Array;
  revision: number;
  updatedAt: string;
  snapshot: Snapshot;
  view: View;
  pageId: string | null;
  query: string;
  navOpen: boolean;
  error: string;
}

interface ElementOptions {
  class?: string;
  testid?: string;
  text?: string;
  title?: string;
  attrs?: Record<string, string>;
  on?: Record<string, EventListener>;
}

const NOTEBOOK_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MAX_SEARCH_RESULTS = 50;

let state: WebState | null = null;
let unlocking = false;
let refreshing = false;

const root = document.getElementById('web-root');
if (!root) throw new Error('Endpaper Web root element is missing.');

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  children: Array<Node | string | null | undefined | false> = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.testid) node.setAttribute('data-testid', options.testid);
  if (options.text !== undefined) node.textContent = options.text;
  if (options.title) node.title = options.title;
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) node.setAttribute(name, value);
  }
  if (options.on) {
    for (const [name, listener] of Object.entries(options.on)) node.addEventListener(name, listener);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function findTestId(testid: string): HTMLElement | null {
  const nodes = document.querySelectorAll<HTMLElement>('[data-testid]');
  for (const node of nodes) {
    if (node.getAttribute('data-testid') === testid) return node;
  }
  return null;
}

function reveal(testid: string): void {
  window.requestAnimationFrame(() => {
    const target = findTestId(testid);
    if (!target) return;
    target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    target.classList.add('is-revealed');
    window.setTimeout(() => target.classList.remove('is-revealed'), 1800);
  });
}

function formatDateTime(value: string): string {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  try {
    return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return parsed.toISOString();
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function rawValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function buildIndex(snapshot: Snapshot): NotebookIndex {
  const blocksById = new Map(snapshot.blocks.map((block) => [block.id, block] as const));
  const entitiesById = new Map(snapshot.entities.map((entity) => [entity.id, entity] as const));
  const tagsByName = new Map(snapshot.tags.map((tag) => [tag.name, tag] as const));
  const pagesById = new Map(snapshot.pages.map((page) => [page.id, page] as const));
  const childrenByParent = new Map<string, SnapshotBlock[]>();
  for (const block of snapshot.blocks) {
    const parent = block.parentId ?? '';
    const list = childrenByParent.get(parent);
    if (list) list.push(block);
    else childrenByParent.set(parent, [block]);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }
  const pageOfBlock = new Map<string, string>();
  for (const block of snapshot.blocks) {
    let cursor: string | null = block.parentId;
    let steps = 0;
    while (cursor && !pagesById.has(cursor) && steps < 10000) {
      cursor = blocksById.get(cursor)?.parentId ?? null;
      steps += 1;
    }
    if (cursor && pagesById.has(cursor)) pageOfBlock.set(block.id, cursor);
  }
  const computed = deriveComputedFields(snapshot.entities, snapshot.tags);
  return { blocksById, entitiesById, tagsByName, pagesById, childrenByParent, computed, pageOfBlock };
}

function orderedPages(snapshot: Snapshot): Array<{ page: SnapshotPage; depth: number }> {
  const byParent = new Map<string, SnapshotPage[]>();
  for (const page of snapshot.pages) {
    const parent = page.parentId ?? '';
    const list = byParent.get(parent);
    if (list) list.push(page);
    else byParent.set(parent, [page]);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  }
  const result: Array<{ page: SnapshotPage; depth: number }> = [];
  const visited = new Set<string>();
  const visit = (parentId: string, depth: number): void => {
    for (const page of byParent.get(parentId) ?? []) {
      if (visited.has(page.id)) continue;
      visited.add(page.id);
      result.push({ page, depth });
      visit(page.id, depth + 1);
    }
  };
  visit('', 0);
  for (const page of snapshot.pages) {
    if (!visited.has(page.id)) {
      visited.add(page.id);
      result.push({ page, depth: 0 });
      visit(page.id, 1);
    }
  }
  return result;
}

function orderedBlocks(index: NotebookIndex, pageId: string): Array<{ block: SnapshotBlock; depth: number }> {
  const result: Array<{ block: SnapshotBlock; depth: number }> = [];
  const visited = new Set<string>();
  const visit = (parentId: string, depth: number): void => {
    for (const block of index.childrenByParent.get(parentId) ?? []) {
      if (visited.has(block.id)) continue;
      visited.add(block.id);
      result.push({ block, depth });
      visit(block.id, depth + 1);
    }
  };
  visit(pageId, 0);
  return result;
}

function entityName(index: NotebookIndex, entityId: string): string {
  return index.blocksById.get(entityId)?.text || entityId;
}

function displayFieldValue(def: FieldDef, entityId: string, fields: Record<string, unknown>, index: NotebookIndex): string {
  if (def.type === 'formula' || def.type === 'rollup') {
    const value = index.computed.get(entityId)?.[def.key];
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
  }
  const value = fields[def.key];
  if (value === null || value === undefined || value === '') return '—';
  if (def.type === 'relation') {
    if (typeof value !== 'string') return rawValue(value) || '—';
    return index.entitiesById.has(value) ? entityName(index, value) : 'Missing entity';
  }
  if (def.type === 'rating') {
    const rating = Number(value);
    if (!Number.isFinite(rating)) return rawValue(value) || '—';
    const filled = Math.max(0, Math.min(5, Math.round(rating)));
    return `${'★'.repeat(filled)}${'☆'.repeat(5 - filled)} ${rating}`;
  }
  if (def.type === 'checkbox') return value === true ? 'Yes' : value === false ? 'No' : rawValue(value) || '—';
  if (def.type === 'number') return typeof value === 'number' && Number.isFinite(value) ? String(value) : rawValue(value) || '—';
  return typeof value === 'string' ? value : rawValue(value) || '—';
}

function fieldValueForSearch(def: FieldDef, entityId: string, fields: Record<string, unknown>, index: NotebookIndex): string {
  if (def.type === 'formula' || def.type === 'rollup') {
    const value = index.computed.get(entityId)?.[def.key];
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  }
  const value = fields[def.key];
  if (def.type === 'relation' && typeof value === 'string' && value) {
    if (index.entitiesById.has(value)) return entityName(index, value);
    return 'Missing entity';
  }
  return rawValue(value);
}

function querySummary(text: string): string {
  const spec = parseInlineQuery(text);
  if (!spec) return 'Inline view with an unreadable specification';
  const parts = [`Inline view of #${spec.tag}`];
  if (spec.filter) parts.push(`filter “${spec.filter}”`);
  parts.push(`sort ${spec.sort}, ${spec.direction === 'asc' ? 'ascending' : 'descending'}`);
  parts.push(`limit ${spec.limit}`);
  return parts.join(' · ');
}

function appendInline(container: HTMLElement, text: string, index: NotebookIndex): void {
  for (const part of splitMentions(text)) {
    if (part.type === 'mention') {
      const label =
        part.kind === 'page'
          ? index.pagesById.get(part.id)?.title
          : index.entitiesById.has(part.id)
            ? entityName(index, part.id)
            : undefined;
      container.append(h('span', { class: 'wmention', text: `@${label ?? part.id}` }));
    } else {
      for (const linkPart of splitLinks(part.text)) {
        if (linkPart.type === 'link') {
          container.append(
            h('a', {
              class: 'wlink',
              text: linkPart.label,
              attrs: { href: linkPart.url, target: '_blank', rel: 'noopener noreferrer nofollow' },
            }),
          );
        } else {
          container.append(document.createTextNode(linkPart.text));
        }
      }
    }
  }
}

function renderEntityMeta(block: SnapshotBlock, index: NotebookIndex): HTMLElement | null {
  const entity = index.entitiesById.get(block.id);
  if (!entity) return null;
  const tag = index.tagsByName.get(entity.tag);
  const meta = h('div', { class: 'wentity', testid: `web-entity-meta-${block.id}` });
  meta.append(h('span', { class: 'wtag', text: `#${entity.tag}` }));
  if (tag) {
    for (const field of tag.fields) {
      const value = displayFieldValue(field, entity.id, entity.fields, index);
      const item = h('span', { class: 'wfield' });
      item.append(h('span', { class: 'wfield-label', text: `${field.label}: ` }), h('span', { class: 'wfield-value', text: value }));
      meta.append(item);
    }
  }
  const known = new Set((tag?.fields ?? []).map((field) => field.key));
  for (const [key, value] of Object.entries(entity.fields)) {
    if (known.has(key)) continue;
    const shown = rawValue(value);
    if (!shown) continue;
    const item = h('span', { class: 'wfield' });
    item.append(h('span', { class: 'wfield-label', text: `${key}: ` }), h('span', { class: 'wfield-value', text: shown }));
    meta.append(item);
  }
  return meta;
}

function renderBlock(block: SnapshotBlock, depth: number, index: NotebookIndex): HTMLElement {
  const kind = ['paragraph', 'heading', 'bullet', 'task', 'query', 'attachment', 'code', 'quote', 'divider'].includes(block.kind)
    ? block.kind
    : 'paragraph';
  const wrapper = h('div', {
    class: `wblock wblock-${kind} wdepth-${Math.min(depth, 8)}`,
    testid: `web-block-${block.id}`,
    attrs: { 'data-kind': block.kind, 'data-depth': String(depth) },
  });

  if (kind === 'heading') {
    const heading = h('h2', { class: 'wheading wtext' });
    appendInline(heading, block.text, index);
    wrapper.append(heading);
  } else if (kind === 'bullet') {
    const row = h('div', { class: 'wbullet' });
    row.append(
      h('span', { class: 'wmarker', text: '•', attrs: { 'aria-hidden': 'true' } }),
      (() => {
        const text = h('div', { class: 'wtext' });
        appendInline(text, block.text, index);
        return text;
      })(),
    );
    wrapper.append(row);
  } else if (kind === 'task') {
    const entity = index.entitiesById.get(block.id);
    const done = entity?.fields.status === 'Done';
    const row = h('div', { class: 'wtask' });
    const box = h('input', {
      class: 'wtask-box',
      attrs: {
        type: 'checkbox',
        disabled: '',
        'aria-label': done ? 'Task complete' : 'Task not complete',
        tabindex: '-1',
      },
    });
    box.checked = done;
    const text = h('div', { class: `wtext${done ? ' is-done' : ''}` });
    appendInline(text, block.text, index);
    row.append(box, text);
    wrapper.append(row);
  } else if (kind === 'quote') {
    const quote = h('blockquote', { class: 'wquote wtext' });
    appendInline(quote, block.text, index);
    wrapper.append(quote);
  } else if (kind === 'code') {
    const pre = h('pre', { class: 'wcode', attrs: { tabindex: '0' } });
    pre.append(h('code', { text: block.text }));
    wrapper.append(pre);
  } else if (kind === 'divider') {
    wrapper.append(h('hr', { class: 'wdivider' }));
  } else if (kind === 'query') {
    const summary = querySummary(block.text);
    wrapper.append(h('div', { class: 'wquery', text: summary }));
  } else if (kind === 'attachment') {
    const spec = parseAttachment(block.text);
    if (spec) {
      const info = h('div', { class: 'wattachment' });
      info.append(
        h('span', { class: 'wattachment-label', text: 'Attachment' }),
        h('span', { class: 'wattachment-name', text: spec.fileName }),
        h('span', { class: 'wattachment-size', text: formatBytes(attachmentByteLength(spec)) }),
      );
      wrapper.append(info);
    } else {
      wrapper.append(h('div', { class: 'wattachment', text: 'Attachment (unreadable)' }));
    }
  } else {
    const paragraph = h('p', { class: 'wtext' });
    appendInline(paragraph, block.text, index);
    wrapper.append(paragraph);
  }

  if (block.tag) {
    const meta = renderEntityMeta(block, index);
    if (meta) wrapper.append(meta);
  }
  return wrapper;
}

function renderComments(snapshot: Snapshot, pageId: string): HTMLElement {
  const comments = (snapshot.comments ?? [])
    .filter((comment) => comment.pageId === pageId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const section = h('section', { class: 'wcomments', testid: 'web-comments' });
  section.append(h('h2', { class: 'wcomments-title', text: `Comments (${comments.length})` }));
  if (comments.length === 0) {
    section.append(h('p', { class: 'empty-inline', testid: 'web-comments-empty', text: 'No comments on this page.' }));
  }
  for (const comment of comments) {
    const item = h('article', { class: 'wcomment', testid: `web-comment-${comment.id}` });
    const meta = h('div', { class: 'wcomment-meta' });
    meta.append(
      h('span', { class: 'wcomment-author', testid: `web-comment-author-${comment.id}`, text: comment.author || 'You' }),
      h('time', {
        class: 'wcomment-time',
        testid: `web-comment-time-${comment.id}`,
        text: formatDateTime(comment.createdAt),
        attrs: comment.createdAt ? { datetime: comment.createdAt } : {},
      }),
    );
    item.append(meta, h('p', { class: 'wcomment-body', testid: `web-comment-body-${comment.id}`, text: comment.body }));
    section.append(item);
  }
  return section;
}

function renderDocumentView(index: NotebookIndex, snapshot: Snapshot): HTMLElement {
  const view = h('section', { class: 'wdocument', testid: 'web-document' });
  const page = state?.pageId ? index.pagesById.get(state.pageId) : undefined;
  if (!page) {
    view.append(
      h('div', { class: 'empty-state', testid: 'web-document-empty' }, [
        h('p', { class: 'empty-title', text: 'Choose a page to start reading.' }),
        h('p', { class: 'empty-copy', text: 'Pages from this snapshot are listed in the notebook navigation.' }),
      ]),
    );
    return view;
  }
  view.setAttribute('data-page-id', page.id);
  view.append(h('h1', { class: 'wdoctitle', testid: 'web-document-title', text: page.title || 'Untitled' }));
  const blocks = orderedBlocks(index, page.id);
  const list = h('div', { class: 'wblocks' });
  if (blocks.length === 0) {
    list.append(h('p', { class: 'empty-inline', testid: 'web-document-blocks-empty', text: 'This page has no blocks yet.' }));
  }
  for (const { block, depth } of blocks) list.append(renderBlock(block, depth, index));
  view.append(list, renderComments(snapshot, page.id));
  return view;
}

function renderEntityCard(entity: SnapshotEntity, tag: TagSchema | undefined, index: NotebookIndex): HTMLElement {
  const card = h('article', {
    class: 'entity-card',
    testid: `web-entity-${entity.id}`,
    attrs: { 'data-entity-id': entity.id, 'data-tag': entity.tag },
  });
  card.id = `web-entity-${entity.id}`;
  const heading = h('header', { class: 'entity-head' });
  heading.append(
    h('h3', { class: 'entity-name', text: entityName(index, entity.id) }),
    h('span', { class: 'wtag', text: `#${entity.tag}` }),
  );
  card.append(heading);
  const list = h('dl', { class: 'field-list' });
  if (tag) {
    for (const field of tag.fields) {
      const row = h('div', { class: 'field-row' });
      row.append(
        h('dt', { class: 'field-label', text: field.label }),
        h('dd', { class: 'field-value', text: displayFieldValue(field, entity.id, entity.fields, index) }),
      );
      list.append(row);
    }
  }
  const known = new Set((tag?.fields ?? []).map((field) => field.key));
  for (const [key, value] of Object.entries(entity.fields)) {
    if (known.has(key)) continue;
    const row = h('div', { class: 'field-row' });
    row.append(h('dt', { class: 'field-label', text: key }), h('dd', { class: 'field-value', text: rawValue(value) || '—' }));
    list.append(row);
  }
  if (!list.childElementCount) list.append(h('p', { class: 'empty-inline', text: 'No fields defined for this tag.' }));
  card.append(list);
  return card;
}

function renderDataView(index: NotebookIndex, snapshot: Snapshot): HTMLElement {
  const view = h('section', { class: 'wdata', testid: 'web-data' });
  view.append(
    h('h1', { class: 'wdoctitle', text: 'Data' }),
    h('p', {
      class: 'wdata-intro',
      text: 'Tags and entities from this snapshot. Formula and rollup values are derived in your browser from the stored source fields.',
    }),
  );
  if (snapshot.entities.length === 0 && snapshot.tags.length === 0) {
    view.append(h('p', { class: 'empty-inline', testid: 'web-data-empty', text: 'This notebook has no tags or entities yet.' }));
    return view;
  }
  const tagNames = [...snapshot.tags.map((tag) => tag.name)];
  for (const entity of snapshot.entities) {
    if (!tagNames.includes(entity.tag)) tagNames.push(entity.tag);
  }
  for (const tagName of tagNames) {
    const tag = index.tagsByName.get(tagName);
    const entities = snapshot.entities
      .filter((entity) => entity.tag === tagName)
      .sort((a, b) => entityName(index, a.id).localeCompare(entityName(index, b.id)) || a.id.localeCompare(b.id));
    const section = h('section', { class: 'datagroup', attrs: { 'data-tag': tagName } });
    const heading = h('header', { class: 'datagroup-head' });
    heading.append(
      h('h2', { class: 'datatag', text: `#${tagName}` }),
      h('span', { class: 'datacount', text: `${entities.length} ${entities.length === 1 ? 'entry' : 'entries'}` }),
    );
    section.append(heading);
    if (entities.length === 0) {
      section.append(h('p', { class: 'empty-inline', text: 'No entries for this tag yet.' }));
    } else {
      const grid = h('div', { class: 'entity-grid' });
      for (const entity of entities) grid.append(renderEntityCard(entity, tag, index));
      section.append(grid);
    }
    view.append(section);
  }
  return view;
}

function searchNotebook(index: NotebookIndex, snapshot: Snapshot, rawQuery: string): SearchHit[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const hits: SearchHit[] = [];
  for (const page of snapshot.pages) {
    const title = page.title || 'Untitled';
    if (title.toLowerCase().includes(query)) {
      hits.push({ kind: 'page', id: page.id, pageId: page.id, pageTitle: title, title, snippet: 'Page' });
    }
  }
  for (const entity of snapshot.entities) {
    const tag = index.tagsByName.get(entity.tag);
    const name = entityName(index, entity.id);
    const searchable: string[] = [name, entity.tag];
    if (tag) {
      for (const field of tag.fields) searchable.push(`${field.label} ${fieldValueForSearch(field, entity.id, entity.fields, index)}`);
    }
    for (const [key, value] of Object.entries(entity.fields)) searchable.push(`${key} ${rawValue(value)}`);
    if (!searchable.join(' ').toLowerCase().includes(query)) continue;
    hits.push({
      kind: 'entity',
      id: entity.id,
      pageId: index.pageOfBlock.get(entity.id) ?? '',
      pageTitle: index.pagesById.get(index.pageOfBlock.get(entity.id) ?? '')?.title ?? '',
      title: name,
      snippet: `#${entity.tag}`,
    });
  }
  for (const block of snapshot.blocks) {
    if (index.entitiesById.has(block.id)) continue;
    if (block.kind === 'divider') continue;
    let searchable = block.text;
    if (block.kind === 'attachment') searchable = parseAttachment(block.text)?.fileName ?? '';
    else if (block.kind === 'query') searchable = querySummary(block.text);
    if (!searchable.toLowerCase().includes(query)) continue;
    const compact = searchable.replace(/\s+/g, ' ').trim();
    const pageId = index.pageOfBlock.get(block.id) ?? '';
    hits.push({
      kind: 'block',
      id: block.id,
      pageId,
      pageTitle: index.pagesById.get(pageId)?.title ?? '',
      title: compact.length > 110 ? `${compact.slice(0, 109)}…` : compact,
      snippet: block.kind === 'code' ? 'Code block' : 'Block',
    });
  }
  return hits.slice(0, MAX_SEARCH_RESULTS);
}

function openSearchHit(hit: SearchHit): void {
  if (!state) return;
  state.navOpen = false;
  state.error = '';
  if (hit.kind === 'entity') {
    state.view = 'data';
    renderApp();
    reveal(`web-entity-${hit.id}`);
    return;
  }
  if (hit.pageId) state.pageId = hit.pageId;
  state.view = 'document';
  renderApp();
  if (hit.kind === 'block') reveal(`web-block-${hit.id}`);
  else window.scrollTo({ top: 0 });
}

function fillSearchResults(container: HTMLElement, index: NotebookIndex, snapshot: Snapshot): void {
  const current = state;
  if (!current) return;
  container.replaceChildren();
  const query = current.query.trim();
  if (!query) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const hits = searchNotebook(index, snapshot, query);
  if (hits.length === 0) {
    container.append(h('p', { class: 'empty-inline', testid: 'web-search-empty', text: 'No matches in this notebook.' }));
    return;
  }
  container.append(h('p', { class: 'search-count', text: `${hits.length} result${hits.length === 1 ? '' : 's'}` }));
  for (const hit of hits) {
    const label = hit.kind === 'page' ? 'Page' : hit.kind === 'entity' ? 'Entity' : 'Block';
    const button = h('button', {
      class: 'search-hit',
      testid: `web-search-hit-${hit.kind}-${hit.id}`,
      attrs: { type: 'button', 'data-kind': hit.kind },
    });
    button.append(
      h('span', { class: 'hit-kind', text: label }),
      h('span', { class: 'hit-title', text: hit.title }),
      h('span', { class: 'hit-context', text: hit.kind === 'page' ? 'Page title' : `${hit.snippet}${hit.pageTitle ? ` · ${hit.pageTitle}` : ''}` }),
    );
    button.addEventListener('click', () => openSearchHit(hit));
    container.append(button);
  }
}

function renderSidebar(index: NotebookIndex, snapshot: Snapshot): HTMLElement {
  const current = state;
  const sidebar = h('aside', { class: 'web-sidebar', attrs: { id: 'web-sidebar', 'aria-label': 'Notebook navigation' } });
  const searchLabel = h('label', {
    class: 'visually-hidden',
    text: 'Search this notebook',
    attrs: { for: 'web-search-input' },
  });
  const searchInput = h('input', {
    class: 'search-input',
    testid: 'web-search-input',
    attrs: {
      id: 'web-search-input',
      type: 'search',
      placeholder: 'Search pages, blocks, entities',
      autocomplete: 'off',
      spellcheck: 'false',
    },
  });
  searchInput.value = current?.query ?? '';
  searchInput.addEventListener('input', () => {
    if (!state) return;
    state.query = searchInput.value;
    fillSearchResults(results, index, snapshot);
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state) {
      state.query = '';
      searchInput.value = '';
      fillSearchResults(results, index, snapshot);
    }
  });
  const searchWrap = h('div', { class: 'search-wrap', attrs: { role: 'search' } });
  searchWrap.append(searchLabel, searchInput);
  const results = h('div', { class: 'search-results', testid: 'web-search-results', attrs: { 'aria-live': 'polite' } });
  results.hidden = true;
  sidebar.append(searchWrap, results);

  const pagesNav = h('nav', { class: 'web-pages', testid: 'web-pages', attrs: { 'aria-label': 'Pages' } });
  pagesNav.append(h('h2', { class: 'sidebar-title', text: 'Pages' }));
  const ordered = orderedPages(snapshot);
  if (ordered.length === 0) {
    pagesNav.append(h('p', { class: 'empty-inline', testid: 'web-pages-empty', text: 'This notebook has no pages yet.' }));
  }
  for (const { page, depth } of ordered) {
    const button = h('button', {
      class: `page-link pdepth-${Math.min(depth, 8)}${current?.pageId === page.id && current.view === 'document' ? ' is-current' : ''}`,
      testid: `web-page-${page.id}`,
      text: page.title || 'Untitled',
      title: page.title || 'Untitled',
      attrs: {
        type: 'button',
        'data-page-id': page.id,
        'data-depth': String(depth),
        ...(current?.pageId === page.id && current.view === 'document' ? { 'aria-current': 'page' } : {}),
      },
    });
    button.addEventListener('click', () => {
      if (!state) return;
      state.pageId = page.id;
      state.view = 'document';
      state.navOpen = false;
      state.error = '';
      renderApp();
      window.scrollTo({ top: 0 });
    });
    pagesNav.append(button);
  }
  sidebar.append(pagesNav);
  fillSearchResults(results, index, snapshot);
  return sidebar;
}

function renderApp(): void {
  if (!root) return;
  const current = state;
  if (!current) {
    renderUnlock();
    return;
  }
  const snapshot = current.snapshot;
  const index = buildIndex(snapshot);
  document.title = `${current.notebookId} · Endpaper Web`;

  const app = h('div', {
    class: `web-app${current.navOpen ? ' nav-open' : ''}`,
    testid: 'web-app',
  });

  const topbar = h('header', { class: 'web-topbar' });
  const brandRow = h('div', { class: 'brand-row' });
  brandRow.append(
    h('span', { class: 'brand-mark', text: 'E', attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'brand-name', text: 'Endpaper' }),
    h('span', { class: 'brand-suffix', text: 'Web' }),
  );
  const idHeading = h('p', { class: 'notebook-id', testid: 'web-notebook-id', text: current.notebookId, title: current.notebookId });
  const updated = current.updatedAt ? ` · updated ${formatDateTime(current.updatedAt)}` : '';
  const status = h('p', { class: 'sync-status', testid: 'web-sync-status', text: `Revision ${current.revision}${updated}` });
  const headingGroup = h('div', { class: 'topbar-heading' });
  headingGroup.append(brandRow, idHeading, status);

  const actions = h('div', { class: 'topbar-actions' });
  const pagesToggle = h('button', {
    class: 'btn btn-ghost pages-toggle',
    testid: 'web-pages-toggle',
    text: 'Pages',
    attrs: {
      type: 'button',
      'aria-controls': 'web-sidebar',
      'aria-expanded': current.navOpen ? 'true' : 'false',
    },
  });
  pagesToggle.addEventListener('click', () => {
    if (!state) return;
    state.navOpen = !state.navOpen;
    const shell = document.querySelector('.web-app');
    shell?.classList.toggle('nav-open', state.navOpen);
    pagesToggle.setAttribute('aria-expanded', state.navOpen ? 'true' : 'false');
  });
  const refreshButton = h('button', {
    class: 'btn',
    testid: 'web-refresh',
    text: 'Refresh',
    attrs: { type: 'button' },
  });
  refreshButton.addEventListener('click', () => {
    void refresh(void 0);
  });
  const lockButton = h('button', {
    class: 'btn btn-strong',
    testid: 'web-lock',
    text: 'Lock',
    attrs: { type: 'button' },
  });
  lockButton.addEventListener('click', () => lock());
  actions.append(pagesToggle, refreshButton, lockButton);
  topbar.append(headingGroup, actions);

  const notice = h('p', { class: 'readonly-banner', testid: 'web-readonly' });
  notice.append(
    h('strong', { text: 'Read-only.' }),
    document.createTextNode(' Editing, comment posting and sync writes stay in the Endpaper desktop app.'),
  );

  const tabs = h('div', { class: 'view-tabs', attrs: { 'aria-label': 'Notebook views' } });
  const documentTab = h('button', {
    class: `tab${current.view === 'document' ? ' is-active' : ''}`,
    testid: 'web-tab-document',
    text: 'Document',
    attrs: { type: 'button', 'aria-pressed': current.view === 'document' ? 'true' : 'false' },
  });
  const dataTab = h('button', {
    class: `tab${current.view === 'data' ? ' is-active' : ''}`,
    testid: 'web-tab-data',
    text: 'Data',
    attrs: { type: 'button', 'aria-pressed': current.view === 'data' ? 'true' : 'false' },
  });
  documentTab.addEventListener('click', () => {
    if (!state) return;
    state.view = 'document';
    state.navOpen = false;
    state.error = '';
    renderApp();
  });
  dataTab.addEventListener('click', () => {
    if (!state) return;
    state.view = 'data';
    state.navOpen = false;
    state.error = '';
    renderApp();
  });
  tabs.append(documentTab, dataTab);

  app.append(topbar, notice, tabs);
  if (current.error) {
    app.append(h('p', { class: 'app-error', testid: 'web-error', text: current.error, attrs: { role: 'alert' } }));
  }

  const body = h('div', { class: 'web-body' });
  body.append(renderSidebar(index, snapshot));
  const main = h('main', { class: 'viewer', attrs: { id: 'web-main' } });
  main.append(current.view === 'data' ? renderDataView(index, snapshot) : renderDocumentView(index, snapshot));
  body.append(main);
  app.append(body);

  root.replaceChildren(app);
}

function renderUnlock(): void {
  if (!root) return;
  document.title = 'Endpaper Web';
  const page = h('main', { class: 'unlock-page' });

  const intro = h('section', { class: 'unlock-intro' });
  const brandRow = h('div', { class: 'brand-row' });
  brandRow.append(
    h('span', { class: 'brand-mark', text: 'E', attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'brand-name', text: 'Endpaper' }),
    h('span', { class: 'brand-suffix', text: 'Web' }),
  );
  intro.append(
    brandRow,
    h('h1', { class: 'unlock-title', text: 'Your notebook, in the browser.' }),
    h('p', {
      class: 'unlock-lede',
      text: 'Endpaper Web reads an encrypted sync snapshot on this device. The passphrase stays in this browser and is never sent to the server.',
    }),
    h('ul', { class: 'unlock-points' }, [
      h('li', { text: 'Read-only document, search and data views' }),
      h('li', { text: 'Works in a desktop browser, phone browser and as an installable PWA' }),
      h('li', { text: 'No notebook data is cached for offline use' }),
    ]),
  );

  const form = h('form', {
    class: 'unlock-card',
    attrs: { id: 'web-unlock-form', novalidate: '' },
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void unlock();
  });

  form.append(h('h2', { class: 'unlock-card-title', text: 'Unlock a notebook' }));

  const originInput = h('input', {
    class: 'field',
    testid: 'web-server-url',
    attrs: { id: 'web-server-url', type: 'text', readonly: '', tabindex: '-1', autocomplete: 'off' },
  });
  originInput.value = window.location.origin;

  const notebookInput = h('input', {
    class: 'field',
    testid: 'web-notebook-id',
    attrs: {
      id: 'web-notebook-id',
      name: 'notebook-id',
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      maxlength: '64',
      required: '',
    },
  });
  const tokenInput = h('input', {
    class: 'field',
    testid: 'web-token',
    attrs: {
      id: 'web-token',
      name: 'token',
      type: 'password',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
    },
  });
  const passphraseInput = h('input', {
    class: 'field',
    testid: 'web-passphrase',
    attrs: {
      id: 'web-passphrase',
      name: 'passphrase',
      type: 'password',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      required: '',
    },
  });

  for (const input of [notebookInput, tokenInput, passphraseInput]) {
    input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  }

  const fieldGroup = (labelText: string, forId: string, input: HTMLElement, hint?: string): HTMLElement => {
    const group = h('div', { class: 'field-group' });
    const hintId = `${forId}-hint`;
    group.append(h('label', { class: 'field-label', text: labelText, attrs: { for: forId } }), input);
    if (hint) {
      input.setAttribute('aria-describedby', hintId);
      group.append(h('p', { class: 'field-hint', text: hint, attrs: { id: hintId } }));
    }
    return group;
  };

  form.append(
    fieldGroup('Server', 'web-server-url', originInput, 'This browser unlocks the snapshot from the server above.'),
    fieldGroup('Notebook id', 'web-notebook-id', notebookInput, 'The id used when sync was configured.'),
    fieldGroup(
      'Access token',
      'web-token',
      tokenInput,
      'Optional on an open local server. Use a session token, a viewer share token, or a legacy token. It stays in this tab’s memory.',
    ),
    fieldGroup(
      'Passphrase',
      'web-passphrase',
      passphraseInput,
      'Used only in this browser to derive the decryption key. It is never sent or stored.',
    ),
  );

  const submit = h('button', {
    class: 'btn btn-primary unlock-submit',
    testid: 'web-unlock',
    text: 'Unlock notebook',
    attrs: { type: 'submit' },
  });
  const loading = h('p', {
    class: 'form-status',
    testid: 'web-loading',
    text: 'Unlocking and decrypting this snapshot…',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  loading.hidden = true;
  const error = h('p', {
    class: 'form-error',
    testid: 'web-error',
    attrs: { role: 'alert', tabindex: '-1' },
  });
  error.hidden = true;
  form.append(submit, loading, error);
  form.append(
    h('p', {
      class: 'field-hint unlock-footnote',
      text: 'The server stores ciphertext only. The token and passphrase are not written to local storage.',
    }),
  );

  page.append(intro, form);
  root.replaceChildren(page);
  notebookInput.focus();
}

async function fetchLatest(
  serverUrl: string,
  notebookId: string,
  token: string,
): Promise<{ revision: number; updatedAt: string; envelope: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${serverUrl}/v1/notebooks/${encodeURIComponent(notebookId)}/latest`, {
      method: 'GET',
      cache: 'no-store',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : undefined,
    });
  } catch {
    throw new Error('Could not reach the sync server. Check that it is running and try again.');
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (response.status === 401) {
    throw new Error('The server rejected that access token (HTTP 401). Check the session token, share token, or legacy token.');
  }
  if (response.status === 403) {
    throw new Error('This access token cannot read that notebook (HTTP 403). Check the notebook id and token permissions.');
  }
  if (response.status === 404) {
    throw new Error('No snapshot exists for this notebook id yet (HTTP 404). Check the id or sync from the Endpaper desktop app first.');
  }
  if (!response.ok) {
    const detail = record && typeof record.message === 'string' ? `: ${record.message}` : '';
    throw new Error(`The sync server returned HTTP ${response.status}${detail}.`);
  }
  const revision = Number(record?.revision);
  if (!record || !Number.isFinite(revision) || revision < 1) {
    throw new Error('The sync server returned an invalid snapshot response.');
  }
  return {
    revision,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    envelope: record.envelope,
  };
}

async function unlock(): Promise<void> {
  if (unlocking || !root) return;
  const form = root.querySelector<HTMLFormElement>('#web-unlock-form');
  if (!form) return;
  const notebookInput = form.querySelector<HTMLInputElement>('[data-testid="web-notebook-id"]');
  const tokenInput = form.querySelector<HTMLInputElement>('[data-testid="web-token"]');
  const passphraseInput = form.querySelector<HTMLInputElement>('[data-testid="web-passphrase"]');
  const loading = form.querySelector<HTMLElement>('[data-testid="web-loading"]');
  const error = form.querySelector<HTMLElement>('[data-testid="web-error"]');
  const submit = form.querySelector<HTMLButtonElement>('[data-testid="web-unlock"]');
  if (!notebookInput || !tokenInput || !passphraseInput || !loading || !error || !submit) return;

  const showError = (message: string, invalid?: HTMLInputElement): void => {
    error.textContent = message;
    error.hidden = false;
    loading.hidden = true;
    submit.disabled = false;
    if (invalid) {
      invalid.setAttribute('aria-invalid', 'true');
      invalid.focus();
    } else {
      error.focus();
    }
  };

  unlocking = true;
  loading.hidden = false;
  error.hidden = true;
  error.textContent = '';
  submit.disabled = true;

  const notebookId = notebookInput.value.trim();
  const token = tokenInput.value.trim();
  const passphrase = passphraseInput.value;
  const serverUrl = window.location.origin;
  try {
    if (!notebookId) throw new Error('Enter a notebook id.');
    if (!NOTEBOOK_ID.test(notebookId)) {
      throw new Error('Notebook id must start with a letter or digit and use letters, digits, hyphens, or underscores (max 64).');
    }
    if (!passphrase) throw new Error('Enter the notebook passphrase.');
    const latest = await fetchLatest(serverUrl, notebookId, token);
    const key = deriveSyncKeyBytes(passphrase, notebookId);
    let snapshot: Snapshot;
    try {
      snapshot = await decryptSnapshotInBrowser(latest.envelope, key, notebookId);
    } catch (decryptError) {
      key.fill(0);
      throw decryptError;
    }
    state = {
      serverUrl,
      notebookId,
      token,
      key,
      revision: latest.revision,
      updatedAt: latest.updatedAt,
      snapshot,
      view: 'document',
      pageId: snapshot.pages[0]?.id ?? null,
      query: '',
      navOpen: false,
      error: '',
    };
    renderApp();
  } catch (unlockError) {
    const message = unlockError instanceof Error ? unlockError.message : String(unlockError);
    let invalid: HTMLInputElement | undefined;
    if (/passphrase|decrypt/i.test(message)) invalid = passphraseInput;
    else if (/token/i.test(message)) invalid = tokenInput;
    else if (/notebook i(?:d|s)|notebook-id/i.test(message)) invalid = notebookInput;
    showError(message, invalid);
  } finally {
    unlocking = false;
  }
}

async function refresh(_ignored: void): Promise<void> {
  const current = state;
  if (!current || refreshing || !root) return;
  refreshing = true;
  const refreshButton = root.querySelector<HTMLButtonElement>('[data-testid="web-refresh"]');
  const status = root.querySelector<HTMLElement>('[data-testid="web-sync-status"]');
  if (refreshButton) refreshButton.disabled = true;
  if (status) status.textContent = 'Refreshing…';
  try {
    const latest = await fetchLatest(current.serverUrl, current.notebookId, current.token);
    const snapshot = await decryptSnapshotInBrowser(latest.envelope, current.key, current.notebookId);
    if (state !== current) return;
    current.snapshot = snapshot;
    current.revision = latest.revision;
    current.updatedAt = latest.updatedAt;
    current.error = '';
    if (!current.pageId || !snapshot.pages.some((page) => page.id === current.pageId)) {
      current.pageId = snapshot.pages[0]?.id ?? null;
    }
    renderApp();
  } catch (refreshError) {
    if (state !== current) return;
    current.error = refreshError instanceof Error ? refreshError.message : String(refreshError);
    renderApp();
  } finally {
    refreshing = false;
  }
}

function lock(): void {
  if (state) {
    try {
      state.key.fill(0);
    } catch {
      // Ignore a key that cannot be wiped.
    }
  }
  state = null;
  renderUnlock();
}

function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return;
  const register = (): void => {
    try {
      navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch(() => {
        // Service workers need a secure context. Unlocking works without one.
      });
    } catch {
      // Service workers need a secure context. Unlocking works without one.
    }
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

renderUnlock();
registerServiceWorker();

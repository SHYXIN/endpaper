import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './db.js';
import {
  ATTACHMENT_BLOB_CHUNK_BYTES,
  DEFAULT_ATTACHMENT_MIME_TYPE,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  attachmentText,
  isValidAttachmentBlobId,
  parseAttachment,
} from './attachments.js';
import { hashAttachmentBytes, parseSnapshotBlobs } from './attachment-blobs.js';
import { exportJson, exportMarkdown, type ExportSnapshot } from './export.js';
import {
  MAX_IMPORT_ROWS,
  findImportField,
  importFieldKey,
  importFieldLabel,
  parseCsvRecords,
  parseImportCell,
  parseMarkdownImport,
  type MarkdownImportBlock,
} from './import.js';
import { parseInlineQuery } from './inline-query.js';
import { deriveComputedFields, isComputedField, type ComputedEntityInput } from './computed.js';
import { parseMentions, renderMentions, type Backlink, type MentionRef, type OutgoingLink, type PageLinks } from './mentions.js';
import { parseSavedView, validateSavedViewInput } from './saved-views.js';
import {
  canonicalTrashSnapshot,
  compareTrashEntries,
  normalizeTrashEntry,
  sortTrashEntries,
} from './trash.js';
import {
  configureSync,
  disableSync,
  getSyncConfigView,
  pruneRemoteRevisions,
  setSyncAutoSync,
  syncNow,
  type SyncNowOptions,
} from './sync.js';
import {
  BLOCK_KINDS,
  DEFAULT_TAGS,
  TAG_COLORS,
  TAG_ICONS,
  coerceFieldValue,
  defaultFieldsFor,
  emptyTagSchema,
  fieldsForTagChange,
  normalizeTagName,
  normalizeTagFields,
  sameJson,
  validatePatch,
  withoutComputedFields,
} from './schema.js';
import type {
  Actor,
  AgentTagSchemaWriteResult,
  AttachmentBlobInfo,
  AttachmentSpec,
  AttachmentSpecV2,
  BlockInput,
  BulkDeleteBlockSnapshot,
  BulkDeleteEntitiesValue,
  BulkSetTagValue,
  BulkUpdateFieldValue,
  BulkWriteResult,
  Comment,
  ConnectionPolicy,
  ConnectionRecord,
  ConnectionTokenResult,
  ContentBlockKind,
  CsvImportInput,
  EditorBlock,
  EntityRecord,
  ExportResult,
  FieldDef,
  ImportResult,
  ImportSkip,
  MigrateAttachmentsResult,
  NotebookChangeStamp,
  NotebookState,
  OpAction,
  OpRecord,
  OpStatus,
  PageInfo,
  PageContentBlock,
  PageSnapshot,
  PageSnapshotBlock,
  PruneRevisionsResult,
  RestoreVersionResult,
  RestoreVersionValue,
  SavedView,
  SavedViewImportResult,
  SavedViewInput,
  SearchHit,
  StoredTrashEntry,
  SyncConfigInput,
  SyncConfigView,
  SyncResult,
  SyncSnapshotBlock,
  SyncSnapshotBlob,
  SyncSnapshotData,
  SyncSnapshotPage,
  TagMeta,
  TagSchema,
  TrashEntry,
  VersionContentSnapshot,
  VersionInfo,
  VersionRecord,
  WriteResult,
} from './types.js';

const HUMAN: Actor = { kind: 'human', name: 'you' };
const VERSIONS_KEY = 'versions';
const MAX_VERSION_NAME_LENGTH = 120;
const MAX_COMMENT_LENGTH = 2000;
const MAX_COMMENT_AUTHOR_LENGTH = 80;
const MIN_CONNECTION_TOKEN_LENGTH = 16;
const MAX_CONNECTION_TOKEN_LENGTH = 512;

interface BlockRow {
  id: string;
  parent_id: string | null;
  page_parent_id: string | null;
  position: number;
  kind: string;
  text: string;
  tag: string | null;
}

interface PageRow {
  id: string;
  text: string;
  position: number;
  page_parent_id: string | null;
}

interface PageMoveValue {
  parentId: string | null;
  position: number;
  siblings?: Array<{ id: string; position: number }>;
  direction?: 'up' | 'down';
}

interface EntityRow {
  id: string;
  tag: string;
  fields_json: string;
}

interface TagRow {
  name: string;
  icon: string;
  color: string;
  schema_json: string;
}

interface CommentRow {
  id: string;
  page_id: string;
  author: string;
  body: string;
  created_at: string;
}

interface RenameTagValue {
  name: string;
  blocks: string[];
  entities: string[];
  queryBlocks: string[];
  /** Schemas whose relation targetTag names follow the rename, on this side of the op. */
  schemas?: Array<{ tag: string; fields: FieldDef[] }>;
}

interface DeletedTagValue {
  tag: TagSchema;
  blocks: Array<Record<string, unknown> & { id: string }>;
  entities: Array<{ id: string; tag: string; fields: Record<string, unknown> }>;
  /** Views for this tag at delete time. Older payloads omit this field. */
  savedViews?: SavedView[];
}

interface SavedViewRow {
  id: string;
  tag: string;
  name: string;
  kind: string;
  filter: string;
  sort_field: string;
  sort_direction: string;
  columns_json: string;
  created_at: string;
}

interface TagMetaValue {
  icon: string;
  color: string;
}

interface TagChangeValue {
  tag: string | null;
  fields: Record<string, unknown> | null;
}

interface OpRow {
  id: number;
  ts: string;
  actor_kind: string;
  actor_name: string;
  action: string;
  target_table: string;
  target_id: string;
  field: string | null;
  old_value: string | null;
  new_value: string | null;
  status: string;
  batch_id: string | null;
  revert_of: number | null;
  reverted_by: number | null;
  redo_of: number | null;
}

interface OpInsert {
  actor: Actor;
  action: OpAction;
  targetTable: string;
  targetId: string;
  field?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  status: OpStatus;
  batchId?: string | null;
  revertOf?: number | null;
  redoOf?: number | null;
}

interface DeletedBlockValue extends BulkDeleteBlockSnapshot {
  /** Descendants of the deleted root, parent before child, without the root itself. */
  blocks?: BulkDeleteBlockSnapshot[];
}

interface OpLike {
  action: OpAction;
  targetTable: string;
  targetId: string;
  field: string | null;
  oldValue: unknown;
  newValue: unknown;
}

interface EntityFilter {
  tag?: string;
  query?: string;
  limit?: number;
}

interface SearchCorpusPage {
  id: string;
  pageId: string;
  pageTitle: string;
  text: string;
  lower: string;
}

interface SearchCorpusEntity {
  id: string;
  pageId: string;
  pageTitle: string;
  tag: string;
  text: string;
  nameLower: string;
  entries: Array<{ label: string; value: string; lower: string }>;
}

interface SearchCorpusBlock {
  id: string;
  pageId: string;
  pageTitle: string;
  text: string;
  lower: string;
  code: boolean;
}

interface SearchCorpus {
  stamp: string;
  pages: SearchCorpusPage[];
  entities: SearchCorpusEntity[];
  blocks: SearchCorpusBlock[];
  pageTitles: Map<string, string>;
  entityNames: Map<string, string>;
}

interface AgentEntityInput {
  tag: string;
  text: string;
  fields?: Record<string, unknown>;
}

function rowJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Read a tag-change payload. Legacy rows stored only the tag string or null. */
function readTagChange(raw: unknown): TagChangeValue {
  if (typeof raw === 'string') return { tag: raw, fields: null };
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as { tag?: unknown; fields?: unknown };
    const fields = record.fields;
    return {
      tag: typeof record.tag === 'string' ? record.tag : null,
      fields:
        fields !== null && typeof fields === 'object' && !Array.isArray(fields)
          ? (fields as Record<string, unknown>)
          : null,
    };
  }
  return { tag: null, fields: null };
}

const TAGGABLE_BLOCK_KINDS: readonly string[] = ['paragraph', 'heading', 'bullet', 'task'];

function truncate(text: string, max = 56): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return `"${truncate(value, 40)}"`;
  if (value === null || value === undefined) return 'empty';
  return String(value);
}

const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 50;
const SEARCH_SNIPPET_LENGTH = 150;

function flattenSnippetText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function snippetAround(text: string, needle: string, maxLength = SEARCH_SNIPPET_LENGTH): string {
  const flat = flattenSnippetText(text);
  if (flat.length <= maxLength) return flat;
  const index = flat.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return `${flat.slice(0, maxLength - 1)}…`;
  const room = Math.max(0, maxLength - Math.min(needle.length, maxLength));
  let start = Math.max(0, index - Math.floor(room / 2));
  const end = Math.min(flat.length, start + maxLength);
  start = Math.max(0, end - maxLength);
  const slice = flat.slice(start, end);
  return `${start > 0 ? '…' : ''}${slice}${end < flat.length ? '…' : ''}`;
}

function searchFieldEntries(
  fields: Record<string, unknown>,
  schema: TagSchema | undefined,
  resolveRelation?: (id: string) => string | undefined,
): Array<{ label: string; value: string }> {
  const keys: string[] = [];
  const labels = new Map<string, string>();
  const defs = new Map<string, FieldDef>();
  for (const def of schema?.fields ?? []) {
    keys.push(def.key);
    labels.set(def.key, def.label);
    defs.set(def.key, def);
  }
  for (const key of Object.keys(fields)) {
    if (!labels.has(key)) keys.push(key);
  }
  const entries: Array<{ label: string; value: string }> = [];
  for (const key of keys) {
    const raw = fields[key];
    if (raw === undefined || raw === null) continue;
    const def = defs.get(key);
    const value =
      def?.type === 'relation' && typeof raw === 'string' && raw !== ''
        ? (resolveRelation?.(raw) ?? raw)
        : String(raw);
    entries.push({ label: labels.get(key) ?? key, value });
  }
  return entries;
}

export class Notebook {
  private constructor(
    private readonly db: DatabaseSync,
    readonly filePath: string,
  ) {}

  /**
   * P3-06 caches. The stamp combines PRAGMA data_version, the newest op_log id
   * and a local epoch bumped when this connection replaces content without
   * appending an op (sync import). Any outside commit changes data_version
   * even when it writes raw SQL and adds no op_log row.
   */
  private searchCache: SearchCorpus | null = null;
  private searchResultCache = new Map<string, SearchHit[]>();
  private contentEpoch = 0;

  static open(filePath: string): Notebook {
    const absolute = filePath === ':memory:' ? filePath : path.resolve(filePath);
    if (absolute !== ':memory:') mkdirSync(path.dirname(absolute), { recursive: true });
    const db = openDatabase(absolute);
    const notebook = new Notebook(db, absolute);
    notebook.seedIfEmpty();
    return notebook;
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors so the original error survives
      }
      throw error;
    }
  }

  /* ------------------------------------------------------------------ */
  /* attachment blob store                                               */
  /* ------------------------------------------------------------------ */

  /** Metadata for one stored blob, or null for an unknown or invalid id. */
  getAttachmentBlobInfo(blobId: string): AttachmentBlobInfo | null {
    if (!isValidAttachmentBlobId(blobId)) return null;
    const row = this.db
      .prepare('SELECT id, size, chunk_count, created_at FROM attachment_blobs WHERE id = ?')
      .get(blobId) as { id: string; size: number; chunk_count: number; created_at: string } | undefined;
    if (!row) return null;
    return { id: row.id, size: Number(row.size), chunkCount: Number(row.chunk_count), createdAt: row.created_at };
  }

  /** Stored blob metadata, sorted by content hash. No bytes are returned. */
  listAttachmentBlobs(): AttachmentBlobInfo[] {
    const rows = this.db
      .prepare('SELECT id, size, chunk_count, created_at FROM attachment_blobs ORDER BY id')
      .all() as unknown as Array<{ id: string; size: number; chunk_count: number; created_at: string }>;
    return rows.map((row) => ({
      id: row.id,
      size: Number(row.size),
      chunkCount: Number(row.chunk_count),
      createdAt: row.created_at,
    }));
  }

  /** True when metadata, chunk count and stored byte length all agree with the spec. */
  private attachmentBlobIsUsable(blobId: string, size: number): boolean {
    const row = this.db
      .prepare('SELECT size, chunk_count FROM attachment_blobs WHERE id = ?')
      .get(blobId) as { size: number; chunk_count: number } | undefined;
    if (!row || Number(row.size) !== size) return false;
    const stats = this.db
      .prepare('SELECT COUNT(*) AS chunks, COALESCE(SUM(length(data)), 0) AS bytes FROM attachment_blob_chunks WHERE blob_id = ?')
      .get(blobId) as { chunks: number; bytes: number };
    return Number(stats.chunks) === Number(row.chunk_count) && Number(stats.bytes) === size;
  }

  private assertAttachmentBlob(spec: AttachmentSpecV2): void {
    if (!this.attachmentBlobIsUsable(spec.blobId, spec.size)) {
      throw new Error(`Attachment blob not found or damaged: ${spec.blobId}`);
    }
  }

  /** Store bytes that are already in memory (legacy v1 migration and tests). */
  private storeAttachmentBytes(bytes: Uint8Array): AttachmentBlobInfo {
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`File is too large. The attachment limit is ${Math.floor(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB.`);
    }
    const id = hashAttachmentBytes(bytes);
    const existing = this.getAttachmentBlobInfo(id);
    if (existing) {
      if (!this.attachmentBlobIsUsable(id, bytes.length)) throw new Error(`Attachment blob is damaged: ${id}`);
      return existing;
    }
    const createdAt = new Date().toISOString();
    const chunkCount = Math.ceil(bytes.length / ATTACHMENT_BLOB_CHUNK_BYTES);
    this.db
      .prepare('INSERT INTO attachment_blobs (id, size, chunk_count, created_at) VALUES (?, ?, ?, ?)')
      .run(id, bytes.length, chunkCount, createdAt);
    const insertChunk = this.db.prepare('INSERT INTO attachment_blob_chunks (blob_id, seq, data) VALUES (?, ?, ?)');
    for (let seq = 0, offset = 0; offset < bytes.length; seq += 1, offset += ATTACHMENT_BLOB_CHUNK_BYTES) {
      const end = Math.min(offset + ATTACHMENT_BLOB_CHUNK_BYTES, bytes.length);
      insertChunk.run(id, seq, Buffer.from(bytes.subarray(offset, end)));
    }
    return { id, size: bytes.length, chunkCount, createdAt };
  }

  /**
   * Import a file into the content-addressed blob store without loading the
   * whole file. The first pass streams 64 KiB reads into SHA-256; inside one
   * synchronous transaction the second pass reads bounded 1 MiB chunks into
   * `attachment_blob_chunks`, re-hashes them and rolls back if the source
   * changed. Identical bytes store once and return the same blob id.
   */
  async importAttachmentFile(
    filePath: string,
    options: { fileName?: string; mimeType?: string } = {},
  ): Promise<AttachmentSpecV2> {
    if (typeof filePath !== 'string' || filePath.length === 0) throw new Error('Invalid attachment file path.');
    if (options.fileName !== undefined && typeof options.fileName !== 'string') {
      throw new Error('Attachment file name must be 1 to 200 characters.');
    }
    if (options.mimeType !== undefined && typeof options.mimeType !== 'string') throw new Error('Invalid attachment.');
    const fileName = String(options.fileName ?? path.basename(filePath)).trim();
    if (fileName.length === 0 || fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH) {
      throw new Error('Attachment file name must be 1 to 200 characters.');
    }
    const mimeType = String(options.mimeType ?? DEFAULT_ATTACHMENT_MIME_TYPE).trim() || DEFAULT_ATTACHMENT_MIME_TYPE;
    const limitMb = Math.floor(MAX_ATTACHMENT_BYTES / (1024 * 1024));
    const hash = createHash('sha256');
    let size = 0;
    for await (const piece of createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
      const chunk = piece as Buffer;
      size += chunk.length;
      if (size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`File is too large. The attachment limit is ${limitMb} MB.`);
      }
      hash.update(chunk);
    }
    const id = hash.digest('hex');
    const existing = this.getAttachmentBlobInfo(id);
    if (existing) {
      if (!this.attachmentBlobIsUsable(id, size)) throw new Error(`Attachment blob is damaged: ${id}`);
      return { version: 2, fileName, mimeType, blobId: id, size };
    }
    this.tx(() => {
      // Another connection may have stored the same bytes between the two passes.
      const raced = this.getAttachmentBlobInfo(id);
      if (raced) {
        if (!this.attachmentBlobIsUsable(id, size)) throw new Error(`Attachment blob is damaged: ${id}`);
        return;
      }
      this.db
        .prepare('INSERT INTO attachment_blobs (id, size, chunk_count, created_at) VALUES (?, ?, ?, ?)')
        .run(id, size, Math.ceil(size / ATTACHMENT_BLOB_CHUNK_BYTES), new Date().toISOString());
      const fd = openSync(filePath, 'r');
      const buffer = Buffer.allocUnsafe(ATTACHMENT_BLOB_CHUNK_BYTES);
      const insertChunk = this.db.prepare('INSERT INTO attachment_blob_chunks (blob_id, seq, data) VALUES (?, ?, ?)');
      const verifyHash = createHash('sha256');
      let seq = 0;
      let total = 0;
      try {
        for (;;) {
          const read = readSync(fd, buffer, 0, ATTACHMENT_BLOB_CHUNK_BYTES, null);
          if (read <= 0) break;
          const chunk = Buffer.from(buffer.subarray(0, read));
          total += read;
          verifyHash.update(chunk);
          insertChunk.run(id, seq, chunk);
          seq += 1;
        }
      } finally {
        closeSync(fd);
      }
      if (total !== size || verifyHash.digest('hex') !== id) {
        throw new Error('File changed while it was being imported.');
      }
    });
    return { version: 2, fileName, mimeType, blobId: id, size };
  }

  /**
   * Stream the stored chunks of one blob in order. Only one SQLite chunk row is
   * held at a time; callers can hash or write each yielded Buffer.
   */
  *iterateAttachmentBlobChunks(blobId: string): Generator<Buffer, void, void> {
    const meta = this.getAttachmentBlobInfo(blobId);
    if (!meta) throw new Error(`Attachment blob not found: ${blobId}`);
    const statement = this.db.prepare('SELECT seq, data FROM attachment_blob_chunks WHERE blob_id = ? ORDER BY seq');
    let expectedSeq = 0;
    for (const row of statement.iterate(blobId) as Iterable<{ seq: number; data: Uint8Array }>) {
      if (Number(row.seq) !== expectedSeq) throw new Error(`Attachment blob is damaged: ${blobId}`);
      expectedSeq += 1;
      yield Buffer.from(row.data);
    }
    if (expectedSeq !== meta.chunkCount) throw new Error(`Attachment blob is damaged: ${blobId}`);
  }

  /** Verify chunk count, size and SHA-256 by streaming every stored chunk. */
  verifyAttachmentBlob(blobId: string): boolean {
    const meta = this.getAttachmentBlobInfo(blobId);
    if (!meta) return false;
    try {
      const hash = createHash('sha256');
      let total = 0;
      for (const chunk of this.iterateAttachmentBlobChunks(blobId)) {
        total += chunk.length;
        hash.update(chunk);
      }
      return total === meta.size && hash.digest('hex') === blobId;
    } catch {
      return false;
    }
  }

  /**
   * Write one blob into `targetPath` by streaming chunks. The file is removed
   * when hashing, metadata or a write fails, so callers never keep a partial.
   */
  writeAttachmentBlobToFile(blobId: string, targetPath: string): void {
    const meta = this.getAttachmentBlobInfo(blobId);
    if (!meta) throw new Error(`Attachment blob not found: ${blobId}`);
    const fd = openSync(targetPath, 'w');
    const hash = createHash('sha256');
    let total = 0;
    try {
      for (const chunk of this.iterateAttachmentBlobChunks(blobId)) {
        let offset = 0;
        while (offset < chunk.length) {
          offset += writeSync(fd, chunk, offset, chunk.length - offset);
        }
        hash.update(chunk);
        total += chunk.length;
      }
      if (total !== meta.size || hash.digest('hex') !== blobId) {
        throw new Error(`Attachment blob is damaged: ${blobId}`);
      }
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
      try {
        unlinkSync(targetPath);
      } catch {
        // no partial file to remove
      }
      throw error;
    }
    closeSync(fd);
  }

  /** Whole-buffer base64 for an on-demand image preview. Verifies the hash first. */
  getAttachmentBlobBase64(blobId: string): string {
    const meta = this.getAttachmentBlobInfo(blobId);
    if (!meta) throw new Error(`Attachment blob not found: ${blobId}`);
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let total = 0;
    for (const chunk of this.iterateAttachmentBlobChunks(blobId)) {
      chunks.push(chunk);
      total += chunk.length;
      hash.update(chunk);
    }
    if (total !== meta.size || hash.digest('hex') !== blobId) throw new Error(`Attachment blob is damaged: ${blobId}`);
    return Buffer.concat(chunks).toString('base64');
  }

  /**
   * Move every legacy inline v1 attachment into the blob store with one
   * append-only update_block op each. Invalid legacy blocks are left untouched
   * and counted as skipped. The migration is idempotent and undoable: undo
   * restores the original inline text, and a later run migrates it again.
   */
  migrateLegacyAttachments(actor: Actor = HUMAN): MigrateAttachmentsResult {
    return this.tx(() => {
      const rows = this.db
        .prepare("SELECT id, text FROM blocks WHERE kind = 'attachment' ORDER BY id")
        .all() as unknown as Array<{ id: string; text: string }>;
      const opIds: number[] = [];
      const batchId = randomUUID();
      let migrated = 0;
      let skipped = 0;
      for (const row of rows) {
        const spec = parseAttachment(row.text);
        if (!spec) {
          skipped += 1;
          continue;
        }
        if (spec.version === 2) continue;
        const bytes = Buffer.from(spec.data, 'base64');
        const blob = this.storeAttachmentBytes(bytes);
        const nextText = attachmentText({
          version: 2,
          fileName: spec.fileName,
          mimeType: spec.mimeType,
          blobId: blob.id,
          size: blob.size,
        });
        const opId = this.insertOp({
          actor,
          action: 'update_block',
          targetTable: 'blocks',
          targetId: row.id,
          field: 'text',
          oldValue: row.text,
          newValue: nextText,
          status: 'applied',
          batchId,
        });
        this.applyDirection(
          {
            action: 'update_block',
            targetTable: 'blocks',
            targetId: row.id,
            field: 'text',
            oldValue: row.text,
            newValue: nextText,
          },
          'forward',
        );
        opIds.push(opId);
        migrated += 1;
      }
      return { migrated, skipped, opIds };
    });
  }

  /** Every stored blob as snapshot/export records, sorted by content id. */
  private snapshotBlobRecords(): SyncSnapshotBlob[] {
    const rows = this.db
      .prepare('SELECT id, size, created_at FROM attachment_blobs ORDER BY id')
      .all() as unknown as Array<{ id: string; size: number; created_at: string }>;
    const chunkStatement = this.db.prepare('SELECT data FROM attachment_blob_chunks WHERE blob_id = ? ORDER BY seq');
    return rows.map((row) => ({
      id: row.id,
      size: Number(row.size),
      createdAt: row.created_at,
      chunks: (chunkStatement.all(row.id) as unknown as Array<{ data: Uint8Array }>).map((chunk) =>
        Buffer.from(chunk.data).toString('base64'),
      ),
    }));
  }

  /** Insert validated snapshot blobs. Existing identical ids are left alone. */
  private insertSnapshotBlobs(records: SyncSnapshotBlob[]): void {
    const insertBlob = this.db.prepare(
      'INSERT INTO attachment_blobs (id, size, chunk_count, created_at) VALUES (?, ?, ?, ?)',
    );
    const insertChunk = this.db.prepare('INSERT INTO attachment_blob_chunks (blob_id, seq, data) VALUES (?, ?, ?)');
    for (const record of records) {
      const existing = this.getAttachmentBlobInfo(record.id);
      if (existing && existing.size === record.size && existing.chunkCount === record.chunks.length) continue;
      if (existing) this.db.prepare('DELETE FROM attachment_blobs WHERE id = ?').run(record.id);
      insertBlob.run(record.id, record.size, record.chunks.length, record.createdAt);
      record.chunks.forEach((chunk, seq) => insertChunk.run(record.id, seq, Buffer.from(chunk, 'base64')));
    }
  }

  /** Reject snapshot attachment blocks whose version 2 blob is missing or mismatched. */
  private validateSnapshotAttachmentBlocks(blocks: Array<{ id?: string; kind?: string; text?: string }>): void {
    for (const block of blocks) {
      if (block?.kind !== 'attachment') continue;
      const spec = parseAttachment(String(block.text ?? ''));
      if (!spec) throw new Error(`Invalid attachment in block ${block.id ?? ''}`);
      if (spec.version === 2) {
        if (!this.attachmentBlobIsUsable(spec.blobId, spec.size)) {
          throw new Error(`Attachment blob not found or damaged: ${spec.blobId}`);
        }
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* seeding                                                             */
  /* ------------------------------------------------------------------ */

  private seedIfEmpty(): void {
    this.tx(() => {
      const tagCount = this.db.prepare('SELECT COUNT(*) AS n FROM tags').get() as { n: number };
      if (Number(tagCount.n) === 0) {
        const insertTag = this.db.prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)');
        for (const tag of DEFAULT_TAGS) {
          insertTag.run(tag.name, tag.icon, tag.color, JSON.stringify(tag.fields));
        }
      }
      const pageCount = this.db.prepare("SELECT COUNT(*) AS n FROM blocks WHERE kind = 'page'").get() as { n: number };
      if (Number(pageCount.n) === 0) this.seedDemoContent();
    });
  }

  private seedDemoContent(): void {
    const insertBlock = this.db.prepare(
      'INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertEntity = this.db.prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)');
    const block = (
      id: string,
      parentId: string | null,
      position: number,
      kind: string,
      text: string,
      tag: string | null = null,
      fields?: Record<string, unknown>,
    ) => {
      insertBlock.run(id, parentId, position, kind, text, tag);
      if (tag && fields) insertEntity.run(id, tag, JSON.stringify(fields));
    };

    block('page-today', null, 0, 'page', 'Thursday, October 22');
    block(
      'b-intro',
      'page-today',
      0,
      'paragraph',
      'Rain all morning. Tea on the porch, then a first coat of paint on the Garden shed door before anyone else was up.',
    );
    block('b-reading', 'page-today', 1, 'heading', 'Reading');
    block('book-hobbit', 'page-today', 2, 'bullet', 'The Hobbit', 'book', {
      author: 'J. R. R. Tolkien',
      status: 'Up next',
      rating: 4,
    });
    block(
      'b-hobbit-note',
      'book-hobbit',
      0,
      'paragraph',
      'Chapter 3: A Short Rest. Write down the riddle game for Sunday.',
    );
    block('book-secret-garden', 'page-today', 3, 'bullet', 'The Secret Garden', 'book', {
      author: 'Frances Hodgson Burnett',
      status: 'Up next',
      rating: 0,
    });
    block('b-week', 'page-today', 4, 'heading', 'This week');
    block('task-vet', 'page-today', 5, 'task', 'Book the vet for the dog', 'task', {
      status: 'To do',
      due: 'Sat, Oct 24',
    });
    block('task-pie', 'page-today', 6, 'task', "Apples and cinnamon for Saturday's pie", 'task', {
      status: 'To do',
      due: 'Sat, Oct 24',
    });
    block('task-library', 'page-today', 7, 'task', 'Return the library books', 'task', {
      status: 'Done',
      due: 'Thu, Oct 22',
    });
    block('b-evening', 'page-today', 8, 'heading', 'Evening');
    block(
      'b-evening-text',
      'page-today',
      9,
      'paragraph',
      'Soup for supper, then two chapters of The Hobbit by the fire. The maples along the lane are nearly all orange now.',
    );
    block('project-bakery', 'page-today', 10, 'bullet', 'Bakery opening', 'project', { status: 'Active' });
    block(
      'b-bakery-note',
      'project-bakery',
      0,
      'paragraph',
      'Theo is painting the shop front. Order the window sign before Friday.',
    );

    block('page-reading', null, 1, 'page', 'Reading list');
    block('book-left-hand', 'page-reading', 0, 'bullet', 'The Left Hand of Darkness', 'book', {
      author: 'Ursula K. Le Guin',
      status: 'Finished',
      rating: 5,
    });
    block('book-earthsea', 'page-reading', 1, 'bullet', 'A Wizard of Earthsea', 'book', {
      author: 'Ursula K. Le Guin',
      status: 'Finished',
      rating: 5,
    });
  }

  /* ------------------------------------------------------------------ */
  /* tags                                                                */
  /* ------------------------------------------------------------------ */

  private mapTagRow(row: TagRow): TagSchema {
    const parsed = parseJson<unknown>(row.schema_json);
    const fields = Array.isArray(parsed)
      ? (parsed as TagSchema['fields'])
      : ((parsed as { fields?: TagSchema['fields'] } | null)?.fields ?? []);
    return { name: row.name, icon: row.icon, color: row.color, fields };
  }

  listTags(): TagSchema[] {
    const rows = this.db.prepare('SELECT name, icon, color, schema_json FROM tags ORDER BY name').all() as unknown as TagRow[];
    return rows.map((row) => this.mapTagRow(row));
  }

  getTag(name: string): TagSchema | null {
    const normalized = normalizeTagName(name);
    const row = this.db.prepare('SELECT name, icon, color, schema_json FROM tags WHERE name = ?').get(normalized) as unknown as TagRow | undefined;
    return row ? this.mapTagRow(row) : null;
  }

  private getTagOrThrow(name: string): TagSchema {
    const tag = this.getTag(name);
    if (!tag) throw new Error(`Tag not found: #${name}`);
    return tag;
  }

  ensureTag(name: string): TagSchema {
    const normalized = normalizeTagName(name);
    const existing = this.getTag(normalized);
    if (existing) return existing;
    const schema = emptyTagSchema(normalized);
    this.db
      .prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)')
      .run(schema.name, schema.icon, schema.color, JSON.stringify(schema.fields));
    return schema;
  }

  /**
   * Validate and normalize a full field-list replacement for an existing tag.
   * The returned snapshots drive the applied op payload, schema undo, and
   * pending approval exactly like a human schema edit. Nothing is written here.
   */
  private buildTagSchemaChange(
    tagName: string,
    fieldsInput: unknown,
  ):
    | { changed: false; name: string; existing: TagSchema; nextSchema: TagSchema }
    | {
        changed: true;
        name: string;
        existing: TagSchema;
        nextSchema: TagSchema;
        oldValue: { fields: FieldDef[]; entities: Record<string, Record<string, unknown>> };
        newValue: { fields: FieldDef[]; entities: Record<string, Record<string, unknown>> };
      } {
    const name = normalizeTagName(tagName);
    const existing = this.getTagOrThrow(name);
    const nextFields = normalizeTagFields(fieldsInput);
    const nextSchema: TagSchema = { ...existing, fields: nextFields };
    if (sameJson(existing.fields, nextFields)) {
      return { changed: false, name, existing, nextSchema };
    }
    const oldEntities: Record<string, Record<string, unknown>> = {};
    const newEntities: Record<string, Record<string, unknown>> = {};
    const storedRows = this.db
      .prepare('SELECT id, fields_json FROM entities WHERE tag = ? ORDER BY id')
      .all(name) as unknown as Array<{ id: string; fields_json: string }>;
    for (const row of storedRows) {
      const stored = parseJson<Record<string, unknown>>(row.fields_json) ?? {};
      const oldFields = withoutComputedFields(existing, stored);
      oldEntities[row.id] = oldFields;
      newEntities[row.id] = fieldsForTagChange(oldFields, existing, nextSchema);
    }
    return {
      changed: true,
      name,
      existing,
      nextSchema,
      oldValue: { fields: existing.fields, entities: oldEntities },
      newValue: { fields: nextFields, entities: newEntities },
    };
  }

  updateTagSchema(tagName: string, fieldsInput: unknown, actor: Actor = HUMAN): TagSchema {
    return this.tx(() => {
      const change = this.buildTagSchemaChange(tagName, fieldsInput);
      if (!change.changed) return change.existing;
      this.insertOp({
        actor,
        action: 'update_tag_schema',
        targetTable: 'tags',
        targetId: change.name,
        field: null,
        oldValue: change.oldValue,
        newValue: change.newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        {
          action: 'update_tag_schema',
          targetTable: 'tags',
          targetId: change.name,
          field: null,
          oldValue: change.oldValue,
          newValue: change.newValue,
        },
        'forward',
      );
      return change.nextSchema;
    });
  }

  /**
   * Agent-attributed full field-list replacement for an existing tag. Approval
   * connections queue one pending op and leave the schema and entity fields
   * unchanged until approveOp. Direct connections apply immediately. Invalid
   * fields or an unknown tag throw before any op is written.
   */
  agentUpdateTagSchema(
    connectionName: string,
    tagName: string,
    fieldsInput: unknown,
  ): AgentTagSchemaWriteResult {
    return this.tx(() => {
      const connection = this.requireConnection(connectionName);
      const change = this.buildTagSchemaChange(tagName, fieldsInput);
      const status: 'applied' | 'pending' = connection.policy === 'approval' ? 'pending' : 'applied';
      if (!change.changed) {
        return { status, opIds: [], schema: change.existing };
      }
      const opId = this.insertOp({
        actor: { kind: 'agent', name: connection.name },
        action: 'update_tag_schema',
        targetTable: 'tags',
        targetId: change.name,
        field: null,
        oldValue: change.oldValue,
        newValue: change.newValue,
        status,
        batchId: randomUUID(),
      });
      if (status === 'applied') {
        this.applyDirection(
          {
            action: 'update_tag_schema',
            targetTable: 'tags',
            targetId: change.name,
            field: null,
            oldValue: change.oldValue,
            newValue: change.newValue,
          },
          'forward',
        );
      }
      if (status === 'pending') {
        return { status, opIds: [opId], schema: change.existing, pendingSchema: change.nextSchema };
      }
      return { status, opIds: [opId], schema: this.getTagOrThrow(change.name) };
    });
  }

  private tagReferenceValue(name: string): RenameTagValue {
    const blockIds = this.db
      .prepare('SELECT id FROM blocks WHERE tag = ? ORDER BY id')
      .all(name) as unknown as Array<{ id: string }>;
    const entityIds = this.db
      .prepare('SELECT id FROM entities WHERE tag = ? ORDER BY id')
      .all(name) as unknown as Array<{ id: string }>;
    const queryRows = this.db
      .prepare("SELECT id, text FROM blocks WHERE kind = 'query' ORDER BY id")
      .all() as unknown as Array<{ id: string; text: string }>;
    return {
      name,
      blocks: blockIds.map((row) => row.id),
      entities: entityIds.map((row) => row.id),
      queryBlocks: queryRows.filter((row) => parseInlineQuery(row.text)?.tag === name).map((row) => row.id),
    };
  }

  private renameTagReferences(source: string, destination: string): void {
    if (source === destination) return;
    const sourceRow = this.db
      .prepare('SELECT name, icon, color, schema_json FROM tags WHERE name = ?')
      .get(source) as unknown as TagRow | undefined;
    if (!sourceRow) throw new Error(`Tag not found: #${source}`);
    const destinationRow = this.db.prepare('SELECT name FROM tags WHERE name = ?').get(destination);
    if (destinationRow) throw new Error(`A tag named #${destination} already exists`);
    this.db
      .prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)')
      .run(destination, sourceRow.icon, sourceRow.color, sourceRow.schema_json);
    this.db.prepare('UPDATE blocks SET tag = ? WHERE tag = ?').run(destination, source);
    this.db.prepare('UPDATE entities SET tag = ? WHERE tag = ?').run(destination, source);
    this.db.prepare('UPDATE saved_views SET tag = ? WHERE tag = ?').run(destination, source);
    const queryRows = this.db
      .prepare("SELECT id, text FROM blocks WHERE kind = 'query' ORDER BY id")
      .all() as unknown as Array<{ id: string; text: string }>;
    const updateQuery = this.db.prepare('UPDATE blocks SET text = ? WHERE id = ?');
    for (const row of queryRows) {
      const spec = parseInlineQuery(row.text);
      if (spec?.tag === source) updateQuery.run(JSON.stringify({ ...spec, tag: destination }), row.id);
    }
    const schemaRows = this.db.prepare('SELECT name, schema_json FROM tags').all() as unknown as Array<{
      name: string;
      schema_json: string;
    }>;
    const updateSchema = this.db.prepare('UPDATE tags SET schema_json = ? WHERE name = ?');
    for (const row of schemaRows) {
      const parsed = parseJson<unknown>(row.schema_json);
      const fields = Array.isArray(parsed)
        ? (parsed as FieldDef[])
        : ((parsed as { fields?: FieldDef[] } | null)?.fields ?? []);
      if (!Array.isArray(fields)) continue;
      let changed = false;
      const nextFields = fields.map((field) => {
        if (field && field.type === 'relation' && field.targetTag === source) {
          changed = true;
          return { ...field, targetTag: destination };
        }
        return field;
      });
      if (changed) updateSchema.run(JSON.stringify(nextFields), row.name);
    }
    this.db.prepare('DELETE FROM tags WHERE name = ?').run(source);
  }

  private relationSchemasForRename(
    from: string,
    to: string,
  ): { oldSchemas: Array<{ tag: string; fields: FieldDef[] }>; newSchemas: Array<{ tag: string; fields: FieldDef[] }> } {
    const oldSchemas: Array<{ tag: string; fields: FieldDef[] }> = [];
    const newSchemas: Array<{ tag: string; fields: FieldDef[] }> = [];
    for (const tag of this.listTags()) {
      if (!tag.fields.some((field) => field.type === 'relation' && field.targetTag === from)) continue;
      oldSchemas.push({ tag: tag.name, fields: tag.fields });
      newSchemas.push({
        tag: tag.name === from ? to : tag.name,
        fields: tag.fields.map((field) =>
          field.type === 'relation' && field.targetTag === from ? { ...field, targetTag: to } : field,
        ),
      });
    }
    return { oldSchemas, newSchemas };
  }

  renameTag(oldName: string, newName: string, actor: Actor = HUMAN): TagSchema {
    return this.tx(() => {
      const from = normalizeTagName(oldName);
      const existing = this.getTagOrThrow(from);
      const to = normalizeTagName(newName);
      if (to === from) return existing;
      if (this.getTag(to)) throw new Error(`A tag named #${to} already exists`);
      const { oldSchemas, newSchemas } = this.relationSchemasForRename(from, to);
      const oldValue: RenameTagValue = { ...this.tagReferenceValue(from), schemas: oldSchemas };
      const newValue: RenameTagValue = { ...oldValue, name: to, schemas: newSchemas };
      this.insertOp({
        actor,
        action: 'rename_tag',
        targetTable: 'tags',
        targetId: from,
        field: null,
        oldValue,
        newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'rename_tag', targetTable: 'tags', targetId: from, field: null, oldValue, newValue },
        'forward',
      );
      return this.getTagOrThrow(to);
    });
  }

  updateTagMeta(name: string, meta: TagMeta, actor: Actor = HUMAN): TagSchema {
    return this.tx(() => {
      const normalized = normalizeTagName(name);
      const existing = this.getTagOrThrow(normalized);
      const input = (meta && typeof meta === 'object' ? meta : {}) as Partial<TagMeta>;
      if (typeof input.icon !== 'string' || !(TAG_ICONS as readonly string[]).includes(input.icon)) {
        throw new Error(`Invalid tag icon: ${String(input.icon)}`);
      }
      if (typeof input.color !== 'string' || !(TAG_COLORS as readonly string[]).includes(input.color)) {
        throw new Error(`Invalid tag color: ${String(input.color)}`);
      }
      const oldValue: TagMetaValue = { icon: existing.icon, color: existing.color };
      const newValue: TagMetaValue = { icon: input.icon, color: input.color };
      if (sameJson(oldValue, newValue)) return existing;
      this.insertOp({
        actor,
        action: 'update_tag_meta',
        targetTable: 'tags',
        targetId: normalized,
        field: null,
        oldValue,
        newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'update_tag_meta', targetTable: 'tags', targetId: normalized, field: null, oldValue, newValue },
        'forward',
      );
      return { ...existing, ...newValue };
    });
  }

  deleteTag(name: string, actor: Actor = HUMAN): void {
    this.tx(() => {
      const normalized = normalizeTagName(name);
      const existing = this.getTagOrThrow(normalized);
      const blockRows = this.db
        .prepare('SELECT id FROM blocks WHERE tag = ? ORDER BY id')
        .all(normalized) as unknown as Array<{ id: string }>;
      const entityRows = this.db
        .prepare('SELECT id, tag, fields_json FROM entities WHERE tag = ? ORDER BY id')
        .all(normalized) as unknown as EntityRow[];
      const oldValue: DeletedTagValue = {
        tag: existing,
        blocks: blockRows.map((row) => this.blockSnapshot(row.id)),
        entities: entityRows.map((row) => ({
          id: row.id,
          tag: row.tag,
          fields: parseJson<Record<string, unknown>>(row.fields_json) ?? {},
        })),
        savedViews: this.listSavedViews().filter((view) => view.tag === normalized),
      };
      this.insertOp({
        actor,
        action: 'delete_tag',
        targetTable: 'tags',
        targetId: normalized,
        field: null,
        oldValue,
        newValue: null,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'delete_tag', targetTable: 'tags', targetId: normalized, field: null, oldValue, newValue: null },
        'forward',
      );
    });
  }

  /* ------------------------------------------------------------------ */
  /* saved views                                                         */
  /* ------------------------------------------------------------------ */

  private savedViewFromRow(row: SavedViewRow): SavedView | null {
    return parseSavedView({
      id: row.id,
      tag: row.tag,
      name: row.name,
      kind: row.kind,
      filter: row.filter,
      sortField: row.sort_field,
      sortDirection: row.sort_direction,
      columns: parseJson<unknown>(row.columns_json),
      createdAt: row.created_at,
    });
  }

  private savedViewRow(id: string): SavedViewRow | undefined {
    return this.db
      .prepare(
        'SELECT id, tag, name, kind, filter, sort_field, sort_direction, columns_json, created_at FROM saved_views WHERE id = ?',
      )
      .get(id) as unknown as SavedViewRow | undefined;
  }

  /** Validate one complete saved-view record and require its tag to exist. */
  private insertSavedViewRecord(raw: unknown, replace = false, requireTag = true): SavedView {
    const view = parseSavedView(raw);
    if (!view) throw new Error('Invalid saved view.');
    if (requireTag && !this.getTag(view.tag)) throw new Error(`Tag not found: #${view.tag}`);
    const statement = replace
      ? 'INSERT OR REPLACE INTO saved_views (id, tag, name, kind, filter, sort_field, sort_direction, columns_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      : 'INSERT INTO saved_views (id, tag, name, kind, filter, sort_field, sort_direction, columns_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
    this.db
      .prepare(statement)
      .run(
        view.id,
        view.tag,
        view.name,
        view.kind,
        view.filter,
        view.sortField,
        view.sortDirection,
        JSON.stringify(view.columns),
        view.createdAt,
      );
    return view;
  }

  private appendSavedViewCreate(view: SavedView, actor: Actor): void {
    this.insertOp({
      actor,
      action: 'create_saved_view',
      targetTable: 'saved_views',
      targetId: view.id,
      field: null,
      oldValue: null,
      newValue: view,
      status: 'applied',
      batchId: randomUUID(),
    });
    this.applyDirection(
      {
        action: 'create_saved_view',
        targetTable: 'saved_views',
        targetId: view.id,
        field: null,
        oldValue: null,
        newValue: view,
      },
      'forward',
    );
  }

  /** List saved views in deterministic creation order, with id as the tie-break. */
  listSavedViews(): SavedView[] {
    const rows = this.db
      .prepare(
        'SELECT id, tag, name, kind, filter, sort_field, sort_direction, columns_json, created_at FROM saved_views ORDER BY created_at, id',
      )
      .all() as unknown as SavedViewRow[];
    const views: SavedView[] = [];
    for (const row of rows) {
      const view = this.savedViewFromRow(row);
      if (view) views.push(view);
    }
    return views;
  }

  /**
   * Create one saved view from a validated draft. Tag input is normalized and
   * must already exist; the name is trimmed to 1..60 characters and duplicate
   * names are allowed. Id and createdAt always come from core. One applied
   * create_saved_view op carries the full record for undo, redo, and sync.
   */
  createSavedView(input: unknown, actor: Actor = HUMAN): SavedView {
    return this.tx(() => {
      const draft = validateSavedViewInput(input);
      this.getTagOrThrow(draft.tag);
      const view: SavedView = {
        ...draft,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
      };
      this.appendSavedViewCreate(view, actor);
      return view;
    });
  }

  /** Delete one saved view and log its full snapshot so undo and redo can restore it. */
  deleteSavedView(id: unknown, actor: Actor = HUMAN): SavedView {
    return this.tx(() => {
      if (typeof id !== 'string' || !id.trim()) throw new Error('Saved view id is required');
      const row = this.savedViewRow(id);
      const view = row ? this.savedViewFromRow(row) : null;
      if (!view) {
        if (row) throw new Error('Invalid saved view.');
        throw new Error(`Saved view not found: ${id}`);
      }
      this.insertOp({
        actor,
        action: 'delete_saved_view',
        targetTable: 'saved_views',
        targetId: view.id,
        field: null,
        oldValue: view,
        newValue: null,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        {
          action: 'delete_saved_view',
          targetTable: 'saved_views',
          targetId: view.id,
          field: null,
          oldValue: view,
          newValue: null,
        },
        'forward',
      );
      return view;
    });
  }

  /**
   * Import legacy or profile-backed records. Valid records whose tag exists
   * keep their original id and createdAt. Invalid records, unknown tags, and
   * ids already in the notebook are skipped. Re-running is idempotent.
   */
  importSavedViews(raw: unknown, actor: Actor = HUMAN): SavedViewImportResult {
    if (!Array.isArray(raw)) throw new Error('Saved views must be an array.');
    return this.tx(() => {
      const existingIds = new Set(this.listSavedViews().map((view) => view.id));
      const imported: SavedView[] = [];
      let skipped = 0;
      for (const candidate of raw) {
        const view = parseSavedView(candidate);
        if (!view || !this.getTag(view.tag) || existingIds.has(view.id)) {
          skipped += 1;
          continue;
        }
        this.appendSavedViewCreate(view, actor);
        existingIds.add(view.id);
        imported.push(view);
      }
      return { imported, skipped };
    });
  }

  /* ------------------------------------------------------------------ */
  /* pages and blocks                                                    */
  /* ------------------------------------------------------------------ */

  private loadAllBlocks(): Map<string, BlockRow> {
    const rows = this.db
      .prepare('SELECT id, parent_id, page_parent_id, position, kind, text, tag FROM blocks')
      .all() as unknown as BlockRow[];
    return new Map(rows.map((row) => [row.id, row]));
  }

  private childrenMap(all: Map<string, BlockRow>): Map<string, BlockRow[]> {
    const map = new Map<string, BlockRow[]>();
    for (const row of all.values()) {
      if (!row.parent_id) continue;
      const list = map.get(row.parent_id) ?? [];
      list.push(row);
      map.set(row.parent_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    }
    return map;
  }

  private collectDescendants(pageId: string, all: Map<string, BlockRow>): Map<string, number> {
    const children = this.childrenMap(all);
    const result = new Map<string, number>();
    const walk = (parentId: string, depth: number) => {
      for (const row of children.get(parentId) ?? []) {
        result.set(row.id, depth);
        walk(row.id, depth + 1);
      }
    };
    walk(pageId, 0);
    return result;
  }

  private pageIdForBlock(blockId: string, all: Map<string, { parent_id: string | null; kind: string }>): string | null {
    let currentId: string | null = blockId;
    const seen = new Set<string>();
    while (currentId) {
      const current = all.get(currentId);
      if (!current) return null;
      if (current.kind === 'page') return currentId;
      if (!current.parent_id || seen.has(current.parent_id)) return null;
      seen.add(current.parent_id);
      currentId = current.parent_id;
    }
    return null;
  }

  private mapPageRow(row: PageRow): PageInfo {
    return { id: row.id, title: row.text, position: row.position, parentId: row.page_parent_id ?? null };
  }

  private getPageRow(pageId: string): PageRow | undefined {
    return this.db
      .prepare("SELECT id, text, position, page_parent_id FROM blocks WHERE id = ? AND kind = 'page'")
      .get(pageId) as unknown as PageRow | undefined;
  }

  private requirePageRow(pageId: string): PageRow {
    const row = this.getPageRow(pageId);
    if (!row) throw new Error(`Page not found: ${pageId}`);
    return row;
  }

  private normalizeParentId(parentId: string | null | undefined): string | null {
    return parentId === null || parentId === undefined || parentId === '' ? null : String(parentId);
  }

  private requireParentPage(parentId: string | null): void {
    if (parentId === null) return;
    const row = this.db.prepare('SELECT kind FROM blocks WHERE id = ?').get(parentId) as { kind: string } | undefined;
    if (!row) throw new Error(`Parent page not found: ${parentId}`);
    if (row.kind !== 'page') throw new Error(`Parent is not a page: ${parentId}`);
  }

  private nextPagePosition(parentId: string | null, excludeId?: string): number {
    const row = (
      excludeId === undefined
        ? this.db
            .prepare("SELECT COALESCE(MAX(position), -1) AS maxPos FROM blocks WHERE kind = 'page' AND page_parent_id IS ?")
            .get(parentId)
        : this.db
            .prepare(
              "SELECT COALESCE(MAX(position), -1) AS maxPos FROM blocks WHERE kind = 'page' AND page_parent_id IS ? AND id <> ?",
            )
            .get(parentId, excludeId)
    ) as { maxPos: number };
    return Number(row.maxPos) + 1;
  }

  private childPageCount(pageId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM blocks WHERE kind = 'page' AND page_parent_id = ?")
      .get(pageId) as { n: number };
    return Number(row.n);
  }

  private rejectPageWithChildren(pageId: string): void {
    if (this.childPageCount(pageId) > 0) {
      throw new Error('Cannot delete a page while it has child pages. Move or delete the child pages first.');
    }
  }

  listPages(): PageInfo[] {
    const rows = this.db
      .prepare("SELECT id, text, position, page_parent_id FROM blocks WHERE kind = 'page' ORDER BY position, id")
      .all() as unknown as PageRow[];
    return rows.map((row) => this.mapPageRow(row));
  }

  getPage(pageId: string): { page: PageInfo; blocks: EditorBlock[] } {
    const all = this.loadAllBlocks();
    const pageRow = all.get(pageId);
    if (!pageRow || pageRow.kind !== 'page') throw new Error(`Page not found: ${pageId}`);
    const children = this.childrenMap(all);
    const blocks: EditorBlock[] = [];
    const walk = (parentId: string, depth: number) => {
      for (const row of children.get(parentId) ?? []) {
        blocks.push({
          id: row.id,
          kind: row.kind as ContentBlockKind,
          text: row.text,
          tag: row.tag,
          depth,
          position: row.position,
        });
        walk(row.id, depth + 1);
      }
    };
    walk(pageId, 0);
    return { page: this.mapPageRow(pageRow), blocks };
  }

  /**
   * Read a page's content blocks for scoped agent reads. The page row is not a
   * block here. Blocks come in tree pre-order with the stored sibling position
   * and their actual parent id. Nothing is written.
   */
  getPageContent(pageId: string): { page: PageInfo; blocks: PageContentBlock[] } {
    const all = this.loadAllBlocks();
    const pageRow = all.get(pageId);
    if (!pageRow || pageRow.kind !== 'page') throw new Error(`Page not found: ${pageId}`);
    const children = this.childrenMap(all);
    const blocks: PageContentBlock[] = [];
    const walk = (parentId: string) => {
      for (const row of children.get(parentId) ?? []) {
        blocks.push({
          id: row.id,
          parentId: row.parent_id,
          position: row.position,
          kind: row.kind,
          text: row.text,
          tag: row.tag,
        });
        walk(row.id);
      }
    };
    walk(pageId);
    return { page: this.mapPageRow(pageRow), blocks };
  }

  /**
   * Derived from existing block text. Callers get unique outgoing mention
   * targets in first-seen order, plus every content block that mentions this
   * page. This read never writes blocks or op_log rows.
   */
  getPageLinks(pageId: string): PageLinks {
    const all = this.loadAllBlocks();
    const pageRow = all.get(pageId);
    if (!pageRow || pageRow.kind !== 'page') throw new Error(`Page not found: ${pageId}`);
    const pages = this.listPages();
    const pageTitles = new Map(pages.map((page) => [page.id, page.title]));
    const entityRows = this.db
      .prepare('SELECT e.id, b.text AS name FROM entities e JOIN blocks b ON b.id = e.id')
      .all() as unknown as Array<{ id: string; name: string }>;
    const entityNames = new Map(entityRows.map((entity) => [entity.id, entity.name]));
    const labelFor = (ref: MentionRef): string | undefined =>
      ref.kind === 'page' ? pageTitles.get(ref.id) : entityNames.get(ref.id);
    const children = this.childrenMap(all);
    const walk = (parentId: string, visit: (row: BlockRow) => void) => {
      for (const row of children.get(parentId) ?? []) {
        visit(row);
        walk(row.id, visit);
      }
    };

    const outgoing: OutgoingLink[] = [];
    const seen = new Set<string>();
    walk(pageId, (row) => {
      if (row.kind === 'query' || row.kind === 'page' || row.kind === 'attachment' || row.kind === 'code' || row.kind === 'divider') return;
      for (const ref of parseMentions(row.text)) {
        const key = `${ref.kind}:${ref.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const label = labelFor(ref);
        outgoing.push({ ...ref, label: label ?? ref.id, exists: label !== undefined });
      }
    });

    const backlinks: Backlink[] = [];
    for (const page of pages) {
      walk(page.id, (row) => {
        if (row.kind === 'query' || row.kind === 'page' || row.kind === 'attachment' || row.kind === 'code' || row.kind === 'divider') return;
        const mentionsPage = parseMentions(row.text).some((ref) => ref.kind === 'page' && ref.id === pageId);
        if (!mentionsPage) return;
        const readable = renderMentions(row.text, labelFor);
        backlinks.push({
          blockId: row.id,
          pageId: page.id,
          pageTitle: page.title,
          snippet: snippetAround(readable, `@${pageRow.text}`, SEARCH_SNIPPET_LENGTH),
        });
      });
    }
    return { outgoing, backlinks };
  }

  /**
   * Case-insensitive literal substring search over page titles, entity text and
   * field values, and other block text. Results come back as pages, then
   * entities, then blocks, each in notebook order.
   */
  search(query: string, limit?: number): SearchHit[] {
    const needle = String(query ?? '').trim();
    if (!needle) return [];
    const numericLimit = limit === undefined || limit === null ? Number.NaN : Number(limit);
    const maxResults = Number.isFinite(numericLimit)
      ? Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(numericLimit)))
      : SEARCH_DEFAULT_LIMIT;
    const lower = needle.toLowerCase();
    const stamp = this.changeStamp();
    const resultKey = `${maxResults}\u0000${lower}`;
    if (this.searchCache?.stamp === stamp) {
      const cached = this.searchResultCache.get(resultKey);
      if (cached) return cached.map((hit) => ({ ...hit }));
    }
    const corpus = this.searchCorpus(stamp);
    const labelFor = (ref: MentionRef) =>
      ref.kind === 'page' ? corpus.pageTitles.get(ref.id) : corpus.entityNames.get(ref.id);

    const pageHits: SearchHit[] = [];
    for (const page of corpus.pages) {
      if (!page.lower.includes(lower)) continue;
      pageHits.push({
        kind: 'page',
        id: page.id,
        pageId: page.pageId,
        pageTitle: page.pageTitle,
        text: page.text,
        snippet: page.text,
      });
      if (pageHits.length >= maxResults) break;
    }

    const entityHits: SearchHit[] = [];
    if (pageHits.length < maxResults) {
      for (const entity of corpus.entities) {
        let snippet: string | null = null;
        if (entity.nameLower.includes(lower)) {
          snippet = snippetAround(renderMentions(entity.text, labelFor), needle);
        } else {
          for (const entry of entity.entries) {
            if (!entry.lower.includes(lower)) continue;
            snippet = snippetAround(`${entry.label}: ${entry.value}`, needle);
            break;
          }
        }
        if (snippet === null) continue;
        entityHits.push({
          kind: 'entity',
          id: entity.id,
          pageId: entity.pageId,
          pageTitle: entity.pageTitle,
          tag: entity.tag,
          text: entity.text,
          snippet,
        });
        if (pageHits.length + entityHits.length >= maxResults) break;
      }
    }

    const blockHits: SearchHit[] = [];
    if (pageHits.length + entityHits.length < maxResults) {
      for (const block of corpus.blocks) {
        if (!block.lower.includes(lower)) continue;
        blockHits.push({
          kind: 'block',
          id: block.id,
          pageId: block.pageId,
          pageTitle: block.pageTitle,
          text: block.text,
          snippet: snippetAround(block.code ? block.text : renderMentions(block.text, labelFor), needle),
        });
        if (pageHits.length + entityHits.length + blockHits.length >= maxResults) break;
      }
    }

    const hits = [...pageHits, ...entityHits, ...blockHits].slice(0, maxResults);
    this.searchResultCache.set(resultKey, hits);
    if (this.searchResultCache.size > 24) {
      const oldest = this.searchResultCache.keys().next().value;
      if (oldest !== undefined) this.searchResultCache.delete(oldest);
    }
    return hits.map((hit) => ({ ...hit }));
  }

  /** Cheap stamp that changes for this connection when content may have changed. */
  private changeStamp(): string {
    return `${this.getDataVersion()}:${this.getRevision()}:${this.contentEpoch}`;
  }

  /**
   * Build the searchable corpus for one change stamp. Field values, derived
   * values and lowercased strings are computed once per stamp instead of once
   * per query. Every read goes through the stamp, so a write from this
   * connection, another connection, or raw SQL starts a fresh corpus.
   */
  private searchCorpus(stamp: string): SearchCorpus {
    if (this.searchCache && this.searchCache.stamp === stamp) return this.searchCache;
    const pages = this.listPages();
    const all = this.loadAllBlocks();
    const children = this.childrenMap(all);
    const tagMap = new Map(this.listTags().map((tag) => [tag.name, tag]));
    const pageTitles = new Map(pages.map((page) => [page.id, page.title]));
    const entityRows = new Map<string, EntityRow>();
    for (const row of this.db.prepare('SELECT id, tag, fields_json FROM entities').all() as unknown as EntityRow[]) {
      entityRows.set(row.id, row);
    }
    const storedFieldsByEntity = new Map<string, Record<string, unknown>>();
    for (const [id, row] of entityRows) {
      storedFieldsByEntity.set(id, parseJson<Record<string, unknown>>(row.fields_json) ?? {});
    }
    // Search matches computed fields and resolved relation labels, so derive
    // them once here when any tag defines a computed field.
    const hasComputed = [...tagMap.values()].some((tag) => tag.fields.some((def) => isComputedField(def)));
    const derivedFieldsByEntity = hasComputed
      ? deriveComputedFields(
          [...entityRows.values()].map((row) => ({
            id: row.id,
            tag: row.tag,
            fields: storedFieldsByEntity.get(row.id) ?? {},
          })),
          [...tagMap.values()],
        )
      : new Map<string, Record<string, number | null>>();
    const entityNames = new Map<string, string>();
    for (const id of entityRows.keys()) {
      const block = all.get(id);
      if (block) entityNames.set(id, block.text);
    }
    const resolveRelation = (id: string) => entityNames.get(id);

    const corpusPages: SearchCorpusPage[] = pages.map((page) => ({
      id: page.id,
      pageId: page.id,
      pageTitle: page.title,
      text: page.title,
      lower: page.title.toLowerCase(),
    }));
    const corpusEntities: SearchCorpusEntity[] = [];
    const corpusBlocks: SearchCorpusBlock[] = [];
    const walk = (page: PageInfo, parentId: string) => {
      for (const row of children.get(parentId) ?? []) {
        const entity = row.kind === 'attachment' || row.kind === 'divider' ? undefined : entityRows.get(row.id);
        if (entity) {
          const stored = storedFieldsByEntity.get(row.id) ?? {};
          const derived = derivedFieldsByEntity.get(row.id);
          const fields = derived ? { ...stored, ...derived } : stored;
          corpusEntities.push({
            id: row.id,
            pageId: page.id,
            pageTitle: page.title,
            tag: entity.tag,
            text: row.text,
            nameLower: row.text.toLowerCase(),
            entries: searchFieldEntries(fields, tagMap.get(entity.tag), resolveRelation).map((entry) => ({
              ...entry,
              lower: entry.value.toLowerCase(),
            })),
          });
        } else if (
          row.kind !== 'page' &&
          row.kind !== 'query' &&
          row.kind !== 'attachment' &&
          row.kind !== 'divider'
        ) {
          corpusBlocks.push({
            id: row.id,
            pageId: page.id,
            pageTitle: page.title,
            text: row.text,
            lower: row.text.toLowerCase(),
            code: row.kind === 'code',
          });
        }
        walk(page, row.id);
      }
    };
    for (const page of pages) walk(page, page.id);
    this.searchResultCache.clear();
    this.searchCache = {
      stamp,
      pages: corpusPages,
      entities: corpusEntities,
      blocks: corpusBlocks,
      pageTitles,
      entityNames,
    };
    return this.searchCache;
  }

  private siblingPages(parentId: string | null): PageRow[] {
    const rows = this.db
      .prepare("SELECT id, text, position, page_parent_id FROM blocks WHERE kind = 'page' AND page_parent_id IS ?")
      .all(parentId) as unknown as PageRow[];
    return rows.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }

  private isPageDescendantOf(pageId: string, ancestorId: string): boolean {
    const pages = this.db
      .prepare("SELECT id, page_parent_id FROM blocks WHERE kind = 'page'")
      .all() as unknown as Array<{ id: string; page_parent_id: string | null }>;
    const byId = new Map(pages.map((page) => [page.id, page]));
    const seen = new Set<string>();
    let current = byId.get(pageId);
    while (current) {
      if (current.id === ancestorId) return true;
      if (seen.has(current.id)) return false;
      seen.add(current.id);
      current = current.page_parent_id ? byId.get(current.page_parent_id) : undefined;
    }
    return false;
  }

  private logPageMove(pageId: string, actor: Actor, oldValue: PageMoveValue, newValue: PageMoveValue): void {
    this.insertOp({
      actor,
      action: 'move_page',
      targetTable: 'blocks',
      targetId: pageId,
      field: null,
      oldValue,
      newValue,
      status: 'applied',
      batchId: randomUUID(),
    });
    this.applyDirection(
      { action: 'move_page', targetTable: 'blocks', targetId: pageId, field: null, oldValue, newValue },
      'forward',
    );
  }

  createPage(title: string, parentPageId?: string | null): PageInfo {
    return this.tx(() => {
      const name = String(title ?? '').trim() || 'Untitled page';
      if (name.length > 200) throw new Error('Page title is too long (max 200 characters)');
      const parentId = this.normalizeParentId(parentPageId);
      this.requireParentPage(parentId);
      const position = this.nextPagePosition(parentId);
      const id = randomUUID();
      const snapshot: PageSnapshot = {
        parentId,
        page: { parentId: null, position, kind: 'page', text: name, tag: null },
        blocks: [{ id: randomUUID(), parentId: id, position: 0, kind: 'paragraph', text: '', tag: null }],
      };
      this.insertOp({
        actor: HUMAN,
        action: 'create_page',
        targetTable: 'blocks',
        targetId: id,
        field: null,
        oldValue: null,
        newValue: snapshot,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'create_page', targetTable: 'blocks', targetId: id, field: null, oldValue: null, newValue: snapshot },
        'forward',
      );
      return { id, title: name, position, parentId };
    });
  }

  renamePage(pageId: string, title: string, actor: Actor = HUMAN): PageInfo {
    return this.tx(() => {
      const name = String(title ?? '').trim();
      if (!name) throw new Error('Page title is required');
      if (name.length > 200) throw new Error('Page title is too long (max 200 characters)');
      const row = this.requirePageRow(pageId);
      if (row.text !== name) {
        this.insertOp({
          actor,
          action: 'rename_page',
          targetTable: 'blocks',
          targetId: pageId,
          field: 'text',
          oldValue: row.text,
          newValue: name,
          status: 'applied',
          batchId: randomUUID(),
        });
        this.applyDirection(
          { action: 'rename_page', targetTable: 'blocks', targetId: pageId, field: 'text', oldValue: row.text, newValue: name },
          'forward',
        );
      }
      return { id: row.id, title: name, position: row.position, parentId: row.page_parent_id ?? null };
    });
  }

  setPageParent(pageId: string, parentId: string | null, actor: Actor = HUMAN): PageInfo {
    return this.tx(() => {
      const row = this.requirePageRow(pageId);
      const parent = this.normalizeParentId(parentId);
      if (parent === pageId) throw new Error('A page cannot be its own parent');
      const currentParent = row.page_parent_id ?? null;
      if (currentParent === parent) return this.mapPageRow(row);
      this.requireParentPage(parent);
      if (parent !== null && this.isPageDescendantOf(parent, pageId)) {
        throw new Error(`Cannot move a page under its descendant: ${parent}`);
      }
      const position = this.nextPagePosition(parent, pageId);
      const oldValue: PageMoveValue = { parentId: currentParent, position: row.position };
      const newValue: PageMoveValue = { parentId: parent, position };
      this.logPageMove(pageId, actor, oldValue, newValue);
      return { id: row.id, title: row.text, position, parentId: parent };
    });
  }

  movePage(pageId: string, direction: 'up' | 'down', actor: Actor = HUMAN): PageInfo {
    if (direction !== 'up' && direction !== 'down') {
      throw new Error(`Invalid page move direction: ${String(direction)}`);
    }
    return this.tx(() => {
      const row = this.requirePageRow(pageId);
      const siblings = this.siblingPages(row.page_parent_id ?? null);
      const index = siblings.findIndex((sibling) => sibling.id === pageId);
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (index < 0 || targetIndex < 0 || targetIndex >= siblings.length) return this.mapPageRow(row);
      const reordered = [...siblings];
      [reordered[index], reordered[targetIndex]] = [reordered[targetIndex], reordered[index]];
      const oldValue: PageMoveValue = {
        parentId: row.page_parent_id ?? null,
        position: row.position,
        siblings: siblings.map((sibling) => ({ id: sibling.id, position: sibling.position })),
      };
      const siblingsAfter = reordered.map((sibling, position) => ({ id: sibling.id, position }));
      const newValue: PageMoveValue = {
        parentId: row.page_parent_id ?? null,
        position: siblingsAfter.find((sibling) => sibling.id === pageId)?.position ?? row.position,
        siblings: siblingsAfter,
        direction,
      };
      this.logPageMove(pageId, actor, oldValue, newValue);
      return this.mapPageRow(this.getPageRow(pageId) ?? row);
    });
  }

  deletePage(pageId: string, actor: Actor = HUMAN): PageInfo {
    return this.tx(() => {
      const row = this.requirePageRow(pageId);
      const count = this.db.prepare("SELECT COUNT(*) AS n FROM blocks WHERE kind = 'page'").get() as { n: number };
      if (Number(count.n) <= 1) throw new Error('Cannot delete the last page');
      this.rejectPageWithChildren(pageId);
      const snapshot = this.pageSnapshot(pageId);
      const entry: StoredTrashEntry = {
        pageId,
        title: row.text,
        deletedAt: new Date().toISOString(),
        snapshot,
      };
      this.writeTrashEntry(entry);
      this.insertOp({
        actor,
        action: 'delete_page',
        targetTable: 'blocks',
        targetId: pageId,
        field: null,
        oldValue: snapshot,
        newValue: null,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'delete_page', targetTable: 'blocks', targetId: pageId, field: null, oldValue: snapshot, newValue: null },
        'forward',
      );
      return this.mapPageRow(row);
    });
  }

  private pageSnapshot(pageId: string): PageSnapshot {
    const all = this.loadAllBlocks();
    const pageRow = all.get(pageId);
    if (!pageRow || pageRow.kind !== 'page') throw new Error(`Page not found: ${pageId}`);
    const descendants = this.collectDescendants(pageId, all);
    const toSnapshot = (id: string): PageSnapshotBlock & { id: string } => {
      const snap = this.blockSnapshot(id);
      return {
        id,
        parentId: snap.parentId,
        position: snap.position,
        kind: snap.kind,
        text: snap.text,
        tag: snap.tag,
        ...(snap.fields !== undefined ? { fields: snap.fields as Record<string, unknown> } : {}),
      };
    };
    return {
      parentId: pageRow.page_parent_id ?? null,
      page: toSnapshot(pageId),
      blocks: [...descendants.keys()].map((id) => toSnapshot(id)),
    };
  }

  private insertPageFromSnapshot(pageId: string, snapshot: PageSnapshot): void {
    this.db
      .prepare(
        "INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, ?, ?, 'page', ?, NULL)",
      )
      .run(pageId, snapshot.parentId ?? null, snapshot.page.position, snapshot.page.text);
    for (const block of snapshot.blocks) {
      if (block.tag) this.ensureTag(block.tag);
      this.db
        .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
        .run(block.id, block.parentId, block.position, block.kind, block.text, block.tag);
      if (block.tag) {
        const fields = withoutComputedFields(
          this.getTag(block.tag),
          block.fields ?? defaultFieldsFor(this.getTagOrThrow(block.tag)),
        );
        this.db
          .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
          .run(block.id, block.tag, JSON.stringify(fields));
      }
    }
  }

  private normalizeBlockInputs(input: BlockInput[]): BlockInput[] {
    if (!Array.isArray(input)) throw new Error('Blocks must be an array');
    const seen = new Set<string>();
    let previousDepth = 0;
    return input.map((raw, index) => {
      const id = String(raw?.id ?? '').trim();
      if (!id) throw new Error(`Block at index ${index} has no id`);
      if (seen.has(id)) throw new Error(`Duplicate block id: ${id}`);
      seen.add(id);
      const kind = String(raw.kind) as ContentBlockKind;
      if (!(BLOCK_KINDS as readonly string[]).includes(kind)) throw new Error(`Invalid block kind: ${raw.kind}`);
      let depth = Number.isFinite(Number(raw.depth)) ? Math.floor(Number(raw.depth)) : 0;
      depth = Math.max(0, depth);
      if (index === 0) depth = 0;
      depth = Math.min(depth, previousDepth + 1);
      previousDepth = depth;
      const tag = raw.tag ? normalizeTagName(raw.tag) : null;
      if (kind === 'query') {
        if (tag) throw new Error(`Query block ${id} cannot have a tag`);
        const spec = parseInlineQuery(String(raw.text ?? ''));
        if (!spec) throw new Error(`Invalid inline query in block ${id}`);
        return { id, kind, text: JSON.stringify(spec), tag: null, depth };
      }
      if (kind === 'attachment') {
        if (tag) throw new Error(`Attachment block ${id} cannot have a tag`);
        const spec = parseAttachment(String(raw.text ?? ''));
        if (!spec) throw new Error(`Invalid attachment in block ${id}`);
        if (spec.version === 2) this.assertAttachmentBlob(spec);
        return { id, kind, text: attachmentText(spec), tag: null, depth };
      }
      if (kind === 'code' || kind === 'quote') {
        if (tag) throw new Error(`${kind === 'code' ? 'Code' : 'Quote'} block ${id} cannot have a tag`);
        return { id, kind, text: String(raw.text ?? ''), tag: null, depth };
      }
      if (kind === 'divider') {
        if (tag) throw new Error(`Divider block ${id} cannot have a tag`);
        if (String(raw.text ?? '') !== '') throw new Error(`Divider block ${id} must be empty`);
        return { id, kind, text: '', tag: null, depth };
      }
      return { id, kind, text: String(raw.text ?? ''), tag, depth };
    });
  }

  private blockSnapshot(id: string): Record<string, unknown> & { id: string; parentId: string | null; position: number; kind: string; text: string; tag: string | null } {
    const row = this.db
      .prepare('SELECT id, parent_id, position, kind, text, tag FROM blocks WHERE id = ?')
      .get(id) as unknown as BlockRow | undefined;
    if (!row) throw new Error(`Block not found: ${id}`);
    const snapshot: Record<string, unknown> & {
      id: string;
      parentId: string | null;
      position: number;
      kind: string;
      text: string;
      tag: string | null;
    } = {
      id: row.id,
      parentId: row.parent_id,
      position: row.position,
      kind: row.kind,
      text: row.text,
      tag: row.tag,
    };
    if (row.tag) {
      const entity = this.db.prepare('SELECT fields_json FROM entities WHERE id = ?').get(id) as { fields_json: string } | undefined;
      snapshot.fields = withoutComputedFields(
        this.getTag(row.tag),
        entity ? parseJson<Record<string, unknown>>(entity.fields_json) ?? {} : defaultFieldsFor(this.getTagOrThrow(row.tag)),
      );
    }
    return snapshot;
  }

  savePage(pageId: string, inputBlocks: BlockInput[], actor: Actor = HUMAN): { opIds: number[] } {
    return this.tx(() => {
      const all = this.loadAllBlocks();
      const pageRow = all.get(pageId);
      if (!pageRow || pageRow.kind !== 'page') throw new Error(`Page not found: ${pageId}`);
      const inputs = this.normalizeBlockInputs(inputBlocks);

      // compute tree shape (parentId + sibling position) from the flat depth list
      const stack: Array<{ depth: number; id: string }> = [];
      const siblingCounts = new Map<string, number>();
      const normalized = inputs.map((block) => {
        while (stack.length && stack[stack.length - 1].depth >= block.depth) stack.pop();
        const parentId = stack.length ? stack[stack.length - 1].id : pageId;
        const position = siblingCounts.get(parentId) ?? 0;
        siblingCounts.set(parentId, position + 1);
        stack.push({ depth: block.depth, id: block.id });
        return { ...block, parentId, position };
      });

      for (const block of normalized) {
        if (block.tag) this.ensureTag(block.tag);
      }

      const existingWithDepth = this.collectDescendants(pageId, all);
      const batchId = randomUUID();
      const opIds: number[] = [];
      const recordApplied = (
        op: Omit<OpInsert, 'actor' | 'status' | 'batchId'>,
        applyValue: { oldValue: unknown; newValue: unknown },
      ) => {
        const opId = this.insertOp({ ...op, actor, status: 'applied', batchId });
        const opLike: OpLike = {
          action: op.action,
          targetTable: op.targetTable,
          targetId: op.targetId,
          field: op.field ?? null,
          oldValue: applyValue.oldValue,
          newValue: applyValue.newValue,
        };
        this.applyDirection(opLike, 'forward');
        opIds.push(opId);
      };

      // 1. insert new blocks in preorder so parents exist before children
      const inputIds = new Set(normalized.map((b) => b.id));
      for (const block of normalized) {
        if (existingWithDepth.has(block.id)) continue;
        if (all.has(block.id)) throw new Error(`Block ${block.id} belongs to another page`);
        const snapshot = {
          parentId: block.parentId,
          position: block.position,
          kind: block.kind,
          text: block.text,
          tag: block.tag,
          fields: block.tag ? defaultFieldsFor(this.getTagOrThrow(block.tag)) : undefined,
        };
        recordApplied(
          { action: 'create_block', targetTable: 'blocks', targetId: block.id, field: null, oldValue: null, newValue: snapshot },
          { oldValue: null, newValue: snapshot },
        );
      }

      // 2. update surviving blocks (text, kind, tag) and moves
      for (const block of normalized) {
        const old = existingWithDepth.has(block.id) ? all.get(block.id) : null;
        if (!old) continue;
        if (old.text !== block.text) {
          recordApplied(
            { action: 'update_block', targetTable: 'blocks', targetId: block.id, field: 'text', oldValue: old.text, newValue: block.text },
            { oldValue: old.text, newValue: block.text },
          );
        }
        if (old.kind !== block.kind) {
          recordApplied(
            { action: 'update_block', targetTable: 'blocks', targetId: block.id, field: 'kind', oldValue: old.kind, newValue: block.kind },
            { oldValue: old.kind, newValue: block.kind },
          );
        }
        if ((old.tag ?? null) !== (block.tag ?? null)) {
          const { oldValue, newValue } = this.tagChangeValues(block.id, old.tag ?? null, block.tag ?? null);
          recordApplied(
            { action: 'update_block', targetTable: 'blocks', targetId: block.id, field: 'tag', oldValue, newValue },
            { oldValue, newValue },
          );
        }
        if (old.parent_id !== block.parentId || old.position !== block.position) {
          const oldMove = { parentId: old.parent_id, position: old.position };
          const newMove = { parentId: block.parentId, position: block.position };
          recordApplied(
            { action: 'move_block', targetTable: 'blocks', targetId: block.id, field: null, oldValue: oldMove, newValue: newMove },
            { oldValue: oldMove, newValue: newMove },
          );
        }
      }

      // 3. delete only top-most removed blocks. Each removed subtree is one
      // undoable op whose snapshot carries the root and all of its descendants.
      const deletedIds = new Set([...existingWithDepth.keys()].filter((id) => !inputIds.has(id)));
      const deletedRoots = [...deletedIds]
        .filter((id) => {
          const parentId = all.get(id)?.parent_id ?? null;
          return !parentId || !deletedIds.has(parentId);
        })
        .sort((a, b) => (existingWithDepth.get(b) ?? 0) - (existingWithDepth.get(a) ?? 0) || a.localeCompare(b));
      const children = this.childrenMap(all);
      const subtreeSnapshot = (rootId: string): DeletedBlockValue => {
        const snapshots: DeletedBlockValue[] = [];
        const walk = (id: string) => {
          snapshots.push(this.blockSnapshot(id) as DeletedBlockValue);
          for (const child of children.get(id) ?? []) walk(child.id);
        };
        walk(rootId);
        const [root, ...descendants] = snapshots;
        return { ...root, ...(descendants.length > 0 ? { blocks: descendants } : {}) };
      };
      for (const id of deletedRoots) {
        const current = this.db.prepare('SELECT id FROM blocks WHERE id = ?').get(id);
        if (!current) continue;
        const snapshot = subtreeSnapshot(id);
        recordApplied(
          { action: 'delete_block', targetTable: 'blocks', targetId: id, field: null, oldValue: snapshot, newValue: null },
          { oldValue: snapshot, newValue: null },
        );
      }

      return { opIds };
    });
  }

  /* ------------------------------------------------------------------ */
  /* entities                                                            */
  /* ------------------------------------------------------------------ */

  private entityRowToRecord(
    row: { id: string; tag: string; fields_json: string; name: string; position: number },
    all?: Map<string, { parent_id: string | null; kind: string }>,
    fields?: Record<string, unknown>,
  ): EntityRecord {
    const blocks = all ?? this.loadBlockLinks();
    return {
      id: row.id,
      tag: row.tag,
      name: row.name,
      fields: fields ?? parseJson<Record<string, unknown>>(row.fields_json) ?? {},
      blockId: row.id,
      pageId: this.pageIdForBlock(row.id, blocks),
      position: row.position,
    };
  }

  /** Parent/kind columns only. Enough to resolve the owning page of an entity. */
  private loadBlockLinks(): Map<string, { parent_id: string | null; kind: string }> {
    const rows = this.db.prepare('SELECT id, parent_id, kind FROM blocks').all() as unknown as Array<{
      id: string;
      parent_id: string | null;
      kind: string;
    }>;
    return new Map(rows.map((row) => [row.id, row]));
  }

  /**
   * Derive computed fields for the requested ids. Every entity row still feeds
   * the derivation context, so rollups and formulas on referenced entities keep
   * resolving when only a page or an id-limited list is read.
   */
  private deriveForInputs(
    inputs: ComputedEntityInput[],
    tags: TagSchema[],
    onlyIds?: ReadonlySet<string>,
  ): Map<string, Record<string, number | null>> {
    if (inputs.length === 0) return new Map();
    if (!tags.some((tag) => tag.fields.some((def) => isComputedField(def)))) return new Map();
    return deriveComputedFields(inputs, tags, onlyIds);
  }

  private mergeDerivedFields(
    records: EntityRecord[],
    derived: Map<string, Record<string, number | null>>,
  ): EntityRecord[] {
    if (derived.size === 0) return records;
    return records.map((entity) => {
      const values = derived.get(entity.id);
      return values ? { ...entity, fields: { ...entity.fields, ...values } } : entity;
    });
  }

  private storedFields(entityId: string): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT fields_json FROM entities WHERE id = ?').get(entityId) as
      | { fields_json: string }
      | undefined;
    return row ? (parseJson<Record<string, unknown>>(row.fields_json) ?? {}) : null;
  }

  listEntities(filter: EntityFilter = {}): EntityRecord[] {
    const rows = this.db
      .prepare(
        'SELECT e.id, e.tag, e.fields_json, b.text AS name, b.position FROM entities e JOIN blocks b ON b.id = e.id ORDER BY b.text COLLATE NOCASE, e.id',
      )
      .all() as unknown as Array<{ id: string; tag: string; fields_json: string; name: string; position: number }>;
    const all = this.loadBlockLinks();
    let candidateRows = rows;
    if (filter.tag) {
      const tag = normalizeTagName(filter.tag);
      candidateRows = candidateRows.filter((row) => row.tag === tag);
    }
    const tags = this.listTags();
    // Without a field-query filter, the limit can drop rows before derivation.
    // A query filter checks computed values too, so every candidate needs them.
    let derivedRows = candidateRows;
    if (!filter.query && filter.limit !== undefined) {
      derivedRows = candidateRows.slice(0, Math.max(0, filter.limit));
    }
    // Parse every row once. The parsed fields feed both the derivation context
    // and the returned records.
    const fieldsById = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      fieldsById.set(row.id, parseJson<Record<string, unknown>>(row.fields_json) ?? {});
    }
    const allInputs: ComputedEntityInput[] = rows.map((row) => ({
      id: row.id,
      tag: row.tag,
      fields: fieldsById.get(row.id) ?? {},
    }));
    const onlyIds =
      derivedRows.length === rows.length ? undefined : new Set(derivedRows.map((row) => row.id));
    const derived = this.deriveForInputs(allInputs, tags, onlyIds);
    let entities = this.mergeDerivedFields(
      derivedRows.map((row) => this.entityRowToRecord(row, all, fieldsById.get(row.id))),
      derived,
    );
    if (filter.query) {
      const needle = filter.query.toLowerCase();
      entities = entities.filter((e) => {
        if (e.name.toLowerCase().includes(needle)) return true;
        return Object.values(e.fields).some(
          (v) => v !== null && v !== undefined && String(v).toLowerCase().includes(needle),
        );
      });
    }
    if (filter.limit !== undefined) entities = entities.slice(0, Math.max(0, filter.limit));
    return entities;
  }

  getEntity(id: string): EntityRecord | null {
    const row = this.db
      .prepare('SELECT e.id, e.tag, e.fields_json, b.text AS name, b.position FROM entities e JOIN blocks b ON b.id = e.id WHERE e.id = ?')
      .get(id) as unknown as { id: string; tag: string; fields_json: string; name: string; position: number } | undefined;
    if (!row) return null;
    const record = this.entityRowToRecord(row);
    const tags = this.listTags();
    const schema = tags.find((tag) => tag.name === row.tag);
    if (!schema || !schema.fields.some((def) => isComputedField(def))) return record;
    // All rows are context for rollups; only this row's values are evaluated.
    const rows = this.db.prepare('SELECT id, tag, fields_json FROM entities').all() as unknown as EntityRow[];
    const values = this.deriveForInputs(
      rows.map((candidate) => ({
        id: candidate.id,
        tag: candidate.tag,
        fields: parseJson<Record<string, unknown>>(candidate.fields_json) ?? {},
      })),
      tags,
      new Set([id]),
    ).get(id);
    return values ? { ...record, fields: { ...record.fields, ...values } } : record;
  }

  private assertRelationTarget(def: FieldDef, value: unknown): void {
    if (def.type !== 'relation' || typeof value !== 'string' || value === '') return;
    const target = this.db.prepare('SELECT tag FROM entities WHERE id = ?').get(value) as { tag: string } | undefined;
    if (!target) throw new Error(`Field "${def.key}" points to a missing entity: ${value}`);
    if (def.targetTag && target.tag !== def.targetTag) {
      throw new Error(`Field "${def.key}" must point to a #${def.targetTag} entity; ${value} is #${target.tag}`);
    }
  }

  private assertRelationTargets(tag: TagSchema, fields: Record<string, unknown>): void {
    for (const def of tag.fields) {
      if (def.type === 'relation') this.assertRelationTarget(def, fields[def.key]);
    }
  }

  private tagChangeValues(blockId: string, oldTag: string | null, newTag: string | null): {
    oldValue: TagChangeValue;
    newValue: TagChangeValue;
  } {
    const oldSchema = oldTag ? (this.getTag(oldTag) ?? undefined) : undefined;
    const storedOld = oldTag ? this.storedFields(blockId) : null;
    const oldFields = storedOld && oldSchema ? withoutComputedFields(oldSchema, storedOld) : storedOld;
    const newSchema = newTag ? this.getTagOrThrow(newTag) : undefined;
    const nextFields = newSchema ? fieldsForTagChange(oldFields, oldSchema, newSchema) : null;
    if (newSchema && nextFields) this.assertRelationTargets(newSchema, nextFields);
    return {
      oldValue: { tag: oldTag, fields: oldFields },
      newValue: { tag: newTag, fields: nextFields },
    };
  }

  /**
   * Retag or untag one taggable block. Compatible old field values survive;
   * missing, incompatible, and dropped keys follow the new tag's schema. Null
   * untags the block and removes its entity row. Undo restores the old payload.
   */
  setBlockTag(blockId: string, newTag: string | null, actor: Actor = HUMAN): EntityRecord | null {
    return this.tx(() => {
      const block = this.db.prepare('SELECT id, kind, tag FROM blocks WHERE id = ?').get(blockId) as
        | { id: string; kind: string; tag: string | null }
        | undefined;
      if (!block) throw new Error(`Block not found: ${blockId}`);
      if (!TAGGABLE_BLOCK_KINDS.includes(block.kind)) throw new Error(`Block ${blockId} cannot have a tag`);
      const nextTag = newTag === null ? null : normalizeTagName(newTag);
      const oldTag = block.tag ?? null;
      if (oldTag === nextTag) return this.getEntity(blockId);

      if (nextTag) this.ensureTag(nextTag);
      const { oldValue, newValue } = this.tagChangeValues(blockId, oldTag, nextTag);
      this.insertOp({
        actor,
        action: 'update_block',
        targetTable: 'blocks',
        targetId: blockId,
        field: 'tag',
        oldValue,
        newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'update_block', targetTable: 'blocks', targetId: blockId, field: 'tag', oldValue, newValue },
        'forward',
      );
      return this.getEntity(blockId);
    });
  }

  private applyFieldPatch(entityId: string, patch: Record<string, unknown>, actor: Actor, status: 'applied' | 'pending'): WriteResult {
    const row = this.db
      .prepare('SELECT e.id, e.tag, e.fields_json FROM entities e JOIN blocks b ON b.id = e.id WHERE e.id = ?')
      .get(entityId) as unknown as EntityRow | undefined;
    if (!row) throw new Error(`Entity not found: ${entityId}`);
    const tag = this.getTagOrThrow(row.tag);
    const clean = validatePatch(tag, patch);
    const current = parseJson<Record<string, unknown>>(row.fields_json) ?? {};
    const changes = Object.entries(clean)
      .filter(([key, value]) => !sameJson(current[key], value))
      .map(([key, value]) => ({ key, oldValue: current[key] ?? null, newValue: value }));
    if (changes.length === 0) {
      return { status, opIds: [], entity: this.getEntity(entityId) };
    }
    for (const change of changes) {
      const def = tag.fields.find((field) => field.key === change.key);
      if (def?.type === 'relation') this.assertRelationTarget(def, change.newValue);
    }
    const batchId = randomUUID();
    const opIds: number[] = [];
    for (const change of changes) {
      const opId = this.insertOp({
        actor,
        action: 'update_field',
        targetTable: 'entities',
        targetId: entityId,
        field: change.key,
        oldValue: change.oldValue,
        newValue: change.newValue,
        status,
        batchId,
      });
      opIds.push(opId);
      if (status === 'applied') {
        this.applyDirection(
          {
            action: 'update_field',
            targetTable: 'entities',
            targetId: entityId,
            field: change.key,
            oldValue: change.oldValue,
            newValue: change.newValue,
          },
          'forward',
        );
      }
    }
    return { status, opIds, entity: this.getEntity(entityId) };
  }

  updateEntityFields(entityId: string, patch: Record<string, unknown>, actor: Actor = HUMAN): WriteResult {
    return this.tx(() => this.applyFieldPatch(entityId, patch, actor, 'applied'));
  }

  private bulkEntityRows(entityIds: unknown): Array<{ id: string; tag: string; fields_json: string; kind: string }> {
    if (!Array.isArray(entityIds) || entityIds.length === 0) throw new Error('Select at least one entity');
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const raw of entityIds) {
      const id = typeof raw === 'string' ? raw : '';
      if (!id) throw new Error(`Entity not found: ${String(raw ?? '')}`);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    const select = this.db.prepare(
      'SELECT e.id, e.tag, e.fields_json, b.kind FROM entities e JOIN blocks b ON b.id = e.id WHERE e.id = ?',
    );
    return ids.map((id) => {
      const row = select.get(id) as
        | { id: string; tag: string; fields_json: string; kind: string }
        | undefined;
      if (!row) throw new Error(`Entity not found: ${id}`);
      return row;
    });
  }

  /**
   * Set one editable source field on a single-tag selection in one op. The
   * value is validated once against the shared schema and relation targets use
   * the same rules as updateEntityFields. Entities already holding the value
   * are skipped. Undo restores each entity's old value.
   */
  bulkUpdateField(entityIds: string[], fieldKey: string, value: unknown, actor: Actor = HUMAN): BulkWriteResult {
    return this.tx(() => {
      const rows = this.bulkEntityRows(entityIds);
      const tagName = rows[0].tag;
      if (!rows.every((row) => row.tag === tagName)) {
        throw new Error('Bulk field edits need entities that share one tag');
      }
      const tag = this.getTagOrThrow(tagName);
      const def = tag.fields.find((field) => field.key === fieldKey);
      if (!def) throw new Error(`Unknown field "${fieldKey}" for tag #${tagName}`);
      if (isComputedField(def)) throw new Error(`Field "${fieldKey}" is computed and read-only`);
      const clean = coerceFieldValue(def, value);
      if (def.type === 'relation') this.assertRelationTarget(def, clean);

      const oldValues: Record<string, unknown> = {};
      const newValues: Record<string, unknown> = {};
      const changedIds: string[] = [];
      for (const row of rows) {
        const fields = parseJson<Record<string, unknown>>(row.fields_json) ?? {};
        const oldValue = fields[fieldKey] ?? null;
        if (sameJson(oldValue, clean)) continue;
        changedIds.push(row.id);
        oldValues[row.id] = oldValue;
        newValues[row.id] = clean;
      }
      if (changedIds.length === 0) return { changed: 0, opIds: [] };

      const oldValue: BulkUpdateFieldValue = { tag: tagName, fieldKey, entityIds: changedIds, values: oldValues };
      const newValue: BulkUpdateFieldValue = { tag: tagName, fieldKey, entityIds: changedIds, values: newValues };
      const opId = this.insertOp({
        actor,
        action: 'bulk_update_field',
        targetTable: 'entities',
        targetId: changedIds[0],
        field: fieldKey,
        oldValue,
        newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        {
          action: 'bulk_update_field',
          targetTable: 'entities',
          targetId: changedIds[0],
          field: fieldKey,
          oldValue,
          newValue,
        },
        'forward',
      );
      return { changed: changedIds.length, opIds: [opId] };
    });
  }

  /**
   * Retag or untag a selection in one op. Each entity's new field map follows
   * fieldsForTagChange, so compatible values survive and incompatible ones take
   * the new schema default. An unknown tag is created with ensureTag. Undo
   * restores every old tag and exact old field map.
   */
  bulkSetTag(entityIds: string[], newTag: string | null, actor: Actor = HUMAN): BulkWriteResult {
    return this.tx(() => {
      const rows = this.bulkEntityRows(entityIds);
      if (newTag !== null && typeof newTag !== 'string') throw new Error('Tag name is required');
      const nextTag = newTag === null ? null : normalizeTagName(newTag);
      const pending = rows.filter((row) => row.tag !== nextTag);
      if (pending.length === 0) return { changed: 0, opIds: [] };
      if (nextTag) this.ensureTag(nextTag);

      const oldChanges: BulkSetTagValue['changes'] = [];
      const newChanges: BulkSetTagValue['changes'] = [];
      for (const row of pending) {
        const { oldValue, newValue } = this.tagChangeValues(row.id, row.tag, nextTag);
        oldChanges.push({ id: row.id, tag: oldValue.tag, fields: oldValue.fields });
        newChanges.push({ id: row.id, tag: newValue.tag, fields: newValue.fields });
      }
      const oldValue: BulkSetTagValue = { newTag: nextTag, changes: oldChanges };
      const newValue: BulkSetTagValue = { newTag: nextTag, changes: newChanges };
      const opId = this.insertOp({
        actor,
        action: 'bulk_set_tag',
        targetTable: 'blocks',
        targetId: pending[0].id,
        field: 'tag',
        oldValue,
        newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        {
          action: 'bulk_set_tag',
          targetTable: 'blocks',
          targetId: pending[0].id,
          field: 'tag',
          oldValue,
          newValue,
        },
        'forward',
      );
      return { changed: pending.length, opIds: [opId] };
    });
  }

  /**
   * Delete the selected tagged blocks and every descendant in their subtrees.
   * The op snapshot holds the full block tree and entity rows in parent-before-
   * child order so one undo restores them. Overlapping selections are deduped.
   */
  bulkDeleteEntities(entityIds: string[], actor: Actor = HUMAN): BulkWriteResult {
    return this.tx(() => {
      const rows = this.bulkEntityRows(entityIds);
      const selected = new Set(rows.map((row) => row.id));
      const all = this.loadAllBlocks();
      const children = this.childrenMap(all);
      const isUnderSelected = (id: string): boolean => {
        const seen = new Set<string>([id]);
        let current = all.get(id)?.parent_id ?? null;
        while (current) {
          if (selected.has(current)) return true;
          if (seen.has(current)) return false;
          seen.add(current);
          current = all.get(current)?.parent_id ?? null;
        }
        return false;
      };
      const roots = rows.map((row) => row.id).filter((id) => !isUnderSelected(id));
      if (roots.length === 0) throw new Error('Could not resolve the selected blocks');
      const ordered: BlockRow[] = [];
      const visited = new Set<string>();
      const walk = (id: string) => {
        if (visited.has(id)) return;
        const row = all.get(id);
        if (!row) return;
        visited.add(id);
        ordered.push(row);
        for (const child of children.get(id) ?? []) walk(child.id);
      };
      for (const root of roots) walk(root);

      const blocks = ordered.map((row) => this.blockSnapshot(row.id) as unknown as BulkDeleteBlockSnapshot);
      const entityQuery = this.db.prepare('SELECT id, tag, fields_json FROM entities WHERE id = ?');
      const entities = ordered.flatMap((row) => {
        const entity = entityQuery.get(row.id) as { id: string; tag: string; fields_json: string } | undefined;
        if (!entity) return [];
        return [
          {
            id: entity.id,
            tag: entity.tag,
            fields: parseJson<Record<string, unknown>>(entity.fields_json) ?? {},
          },
        ];
      });
      const oldValue: BulkDeleteEntitiesValue = { roots, blocks, entities };
      const opId = this.insertOp({
        actor,
        action: 'bulk_delete_entities',
        targetTable: 'blocks',
        targetId: roots[0],
        field: null,
        oldValue,
        newValue: null,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        {
          action: 'bulk_delete_entities',
          targetTable: 'blocks',
          targetId: roots[0],
          field: null,
          oldValue,
          newValue: null,
        },
        'forward',
      );
      return { changed: blocks.length, opIds: [opId] };
    });
  }

  /* ------------------------------------------------------------------ */
  /* page comments                                                       */
  /* ------------------------------------------------------------------ */

  private mapCommentRow(row: CommentRow): Comment {
    return { id: row.id, pageId: row.page_id, author: row.author, body: row.body, createdAt: row.created_at };
  }

  listComments(pageId?: string): Comment[] {
    const rows =
      pageId === undefined
        ? (this.db
            .prepare('SELECT id, page_id, author, body, created_at FROM comments ORDER BY created_at, id')
            .all() as unknown as CommentRow[])
        : (this.db
            .prepare('SELECT id, page_id, author, body, created_at FROM comments WHERE page_id = ? ORDER BY created_at, id')
            .all(pageId) as unknown as CommentRow[]);
    return rows.map((row) => this.mapCommentRow(row));
  }

  /**
   * Add a plain-text comment to a page. The write appends one add_comment op
   * that History can undo. Comments stay tied to the page id, so deleting a
   * page keeps its comments and restoring the page shows them again.
   */
  addComment(pageId: string, body: string, author = 'You'): Comment {
    return this.tx(() => {
      this.requirePageRow(pageId);
      const text = typeof body === 'string' ? body.trim() : '';
      if (!text) throw new Error('Comment body is required');
      if (text.length > MAX_COMMENT_LENGTH) {
        throw new Error(`Comment body is too long (max ${MAX_COMMENT_LENGTH} characters)`);
      }
      const cleanAuthor = typeof author === 'string' ? author.trim() || 'You' : 'You';
      if (cleanAuthor.length > MAX_COMMENT_AUTHOR_LENGTH) {
        throw new Error(`Comment author is too long (max ${MAX_COMMENT_AUTHOR_LENGTH} characters)`);
      }
      const comment: Comment = {
        id: randomUUID(),
        pageId,
        author: cleanAuthor,
        body: text,
        createdAt: new Date().toISOString(),
      };
      this.insertOp({
        actor: HUMAN,
        action: 'add_comment',
        targetTable: 'comments',
        targetId: pageId,
        field: null,
        oldValue: null,
        newValue: comment,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        {
          action: 'add_comment',
          targetTable: 'comments',
          targetId: pageId,
          field: null,
          oldValue: null,
          newValue: comment,
        },
        'forward',
      );
      return comment;
    });
  }

  /* ------------------------------------------------------------------ */
  /* connections and agent writes                                        */
  /* ------------------------------------------------------------------ */

  private mapConnection(row: { name: string; policy: string; created_at: string; has_token: number }): ConnectionRecord {
    return {
      name: row.name,
      policy: row.policy as ConnectionPolicy,
      createdAt: row.created_at,
      hasToken: Boolean(row.has_token),
    };
  }

  listConnections(): ConnectionRecord[] {
    const rows = this.db
      .prepare(
        'SELECT name, policy, created_at, token_hash IS NOT NULL AS has_token FROM connections ORDER BY created_at, name',
      )
      .all() as unknown as Array<{ name: string; policy: string; created_at: string; has_token: number }>;
    return rows.map((row) => this.mapConnection(row));
  }

  getConnection(name: string): ConnectionRecord | null {
    const row = this.db
      .prepare(
        'SELECT name, policy, created_at, token_hash IS NOT NULL AS has_token FROM connections WHERE name = ?',
      )
      .get(String(name ?? '').trim()) as unknown as
      | { name: string; policy: string; created_at: string; has_token: number }
      | undefined;
    return row ? this.mapConnection(row) : null;
  }

  private requireConnection(name: string): ConnectionRecord {
    const connection = this.getConnection(name);
    if (!connection) {
      throw new Error(
        `Connection "${name}" is not registered in this notebook. Add it in Endpaper under Connections first.`,
      );
    }
    return connection;
  }

  createConnection(name: string, policy: ConnectionPolicy = 'approval'): ConnectionRecord {
    return this.tx(() => {
      const clean = String(name ?? '').trim();
      if (!clean) throw new Error('Connection name is required');
      if (clean.length > 64) throw new Error('Connection name is too long (max 64 characters)');
      if (policy !== 'approval' && policy !== 'direct') throw new Error(`Invalid connection policy: ${policy}`);
      if (this.getConnection(clean)) throw new Error(`Connection "${clean}" already exists`);
      const createdAt = new Date().toISOString();
      this.db.prepare('INSERT INTO connections (name, policy, created_at) VALUES (?, ?, ?)').run(clean, policy, createdAt);
      return { name: clean, policy, createdAt, hasToken: false };
    });
  }

  setConnectionPolicy(name: string, policy: ConnectionPolicy): ConnectionRecord {
    return this.tx(() => {
      if (policy !== 'approval' && policy !== 'direct') throw new Error(`Invalid connection policy: ${policy}`);
      const connection = this.requireConnection(name);
      this.db.prepare('UPDATE connections SET policy = ? WHERE name = ?').run(policy, connection.name);
      return { ...connection, policy };
    });
  }

  deleteConnection(name: string): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM connections WHERE name = ?').run(String(name ?? '').trim());
    });
  }

  private hashConnectionToken(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  private assertConnectionTokenAvailable(hash: string, connectionName: string): void {
    const row = this.db
      .prepare('SELECT name FROM connections WHERE token_hash = ? AND name <> ?')
      .get(hash, connectionName) as { name: string } | undefined;
    if (row) throw new Error('That token is already assigned to another connection. Generate a different token.');
  }

  /**
   * Generate a random token when omitted, or store the SHA-256 hash of an
   * explicit token. Rotation replaces the old hash immediately. The plaintext
   * is returned once and never stored, logged, synced, or exported.
   */
  setConnectionToken(name: string, token?: string): ConnectionTokenResult {
    return this.tx(() => {
      const connection = this.requireConnection(name);
      let plaintext: string;
      let hash: string;
      if (token === undefined) {
        plaintext = '';
        hash = '';
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const candidate = randomBytes(32).toString('base64url');
          const candidateHash = this.hashConnectionToken(candidate);
          const used = this.db.prepare('SELECT name FROM connections WHERE token_hash = ?').get(candidateHash);
          if (used) continue;
          plaintext = candidate;
          hash = candidateHash;
          break;
        }
        if (!plaintext || !hash) throw new Error('Could not generate a unique connection token. Try again.');
      } else {
        if (
          typeof token !== 'string' ||
          token.length < MIN_CONNECTION_TOKEN_LENGTH ||
          token.length > MAX_CONNECTION_TOKEN_LENGTH ||
          !/^[\x21-\x7e]+$/.test(token)
        ) {
          throw new Error(
            `Connection token must be ${MIN_CONNECTION_TOKEN_LENGTH} to ${MAX_CONNECTION_TOKEN_LENGTH} visible characters without whitespace.`,
          );
        }
        plaintext = token;
        hash = this.hashConnectionToken(plaintext);
        this.assertConnectionTokenAvailable(hash, connection.name);
      }
      this.db.prepare('UPDATE connections SET token_hash = ? WHERE name = ?').run(hash, connection.name);
      return { token: plaintext, connection: { ...connection, hasToken: true } };
    });
  }

  /** Revoke the connection's token. Later MCP calls with the old token are unauthorized. */
  clearConnectionToken(name: string): ConnectionRecord {
    return this.tx(() => {
      const connection = this.requireConnection(name);
      this.db.prepare('UPDATE connections SET token_hash = NULL WHERE name = ?').run(connection.name);
      return { ...connection, hasToken: false };
    });
  }

  /** Timing-safe token check against the latest stored hash. A missing or empty token never matches. */
  verifyConnectionToken(name: string, token: string): boolean {
    if (typeof token !== 'string' || token.length === 0) return false;
    const row = this.db
      .prepare('SELECT token_hash FROM connections WHERE name = ?')
      .get(String(name ?? '').trim()) as { token_hash: string | null } | undefined;
    if (!row?.token_hash) return false;
    const expected = Buffer.from(row.token_hash, 'hex');
    const actual = Buffer.from(this.hashConnectionToken(token), 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  /** Find the connection whose local token hash matches this plaintext token, or null. */
  authenticateConnectionToken(token: string): string | null {
    if (typeof token !== 'string' || token.length === 0) return null;
    const actual = Buffer.from(this.hashConnectionToken(token), 'hex');
    const rows = this.db
      .prepare('SELECT name, token_hash FROM connections WHERE token_hash IS NOT NULL ORDER BY name')
      .all() as unknown as Array<{ name: string; token_hash: string }>;
    let matched: string | null = null;
    for (const row of rows) {
      const expected = Buffer.from(row.token_hash, 'hex');
      if (expected.length === actual.length && timingSafeEqual(expected, actual)) matched = row.name;
    }
    return matched;
  }

  /** Local-only token hashes keyed by connection name, used to keep tokens through snapshot replacement. */
  private localConnectionTokenHashes(): Map<string, string> {
    const rows = this.db
      .prepare('SELECT name, token_hash FROM connections WHERE token_hash IS NOT NULL')
      .all() as unknown as Array<{ name: string; token_hash: string }>;
    return new Map(rows.map((row) => [row.name, row.token_hash]));
  }

  agentUpdateFields(connectionName: string, entityId: string, patch: Record<string, unknown>): WriteResult {
    return this.tx(() => {
      const connection = this.requireConnection(connectionName);
      const status = connection.policy === 'approval' ? 'pending' : 'applied';
      return this.applyFieldPatch(entityId, patch, { kind: 'agent', name: connection.name }, status);
    });
  }

  agentCreateEntity(connectionName: string, input: AgentEntityInput): WriteResult {
    return this.tx(() => {
      const connection = this.requireConnection(connectionName);
      const tagName = normalizeTagName(input.tag);
      const text = String(input.text ?? '').trim();
      if (!text) throw new Error('Entity text is required');
      const tag = this.ensureTag(tagName);
      const fields = { ...defaultFieldsFor(tag), ...validatePatch(tag, input.fields ?? {}) };
      this.assertRelationTargets(tag, fields);
      const pages = this.listPages();
      if (pages.length === 0) throw new Error('Notebook has no pages');
      const pageId = (pages.find((page) => page.parentId === null) ?? pages[0]).id;
      const max = this.db
        .prepare('SELECT COALESCE(MAX(position), -1) AS maxPos FROM blocks WHERE parent_id = ?')
        .get(pageId) as { maxPos: number };
      const id = randomUUID();
      const snapshot = {
        parentId: pageId,
        position: Number(max.maxPos) + 1,
        kind: tagName === 'task' ? 'task' : 'bullet',
        text,
        tag: tagName,
        fields,
      };
      const status = connection.policy === 'approval' ? 'pending' : 'applied';
      const opId = this.insertOp({
        actor: { kind: 'agent', name: connection.name },
        action: 'create_entity',
        targetTable: 'entities',
        targetId: id,
        field: null,
        oldValue: null,
        newValue: snapshot,
        status,
        batchId: randomUUID(),
      });
      if (status === 'applied') {
        this.applyDirection(
          { action: 'create_entity', targetTable: 'entities', targetId: id, field: null, oldValue: null, newValue: snapshot },
          'forward',
        );
      }
      return { status, opIds: [opId], entity: status === 'applied' ? this.getEntity(id) : null };
    });
  }

  /* ------------------------------------------------------------------ */
  /* op log                                                              */
  /* ------------------------------------------------------------------ */

  private insertOp(op: OpInsert): number {
    const result = this.db
      .prepare(
        `INSERT INTO op_log (ts, actor_kind, actor_name, action, target_table, target_id, field, old_value, new_value, status, batch_id, revert_of, redo_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        op.actor.kind,
        op.actor.name,
        op.action,
        op.targetTable,
        op.targetId,
        op.field ?? null,
        rowJson(op.oldValue),
        rowJson(op.newValue),
        op.status,
        op.batchId ?? null,
        op.revertOf ?? null,
        op.redoOf ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  private getOpRow(id: number): OpRow | undefined {
    return this.db.prepare('SELECT * FROM op_log WHERE id = ?').get(id) as unknown as OpRow | undefined;
  }

  private mapOpRow(row: OpRow, tagMap?: Map<string, TagSchema>): OpRecord & { oldValue: unknown; newValue: unknown } {
    const parsed: OpLike = {
      action: row.action as OpAction,
      targetTable: row.target_table,
      targetId: row.target_id,
      field: row.field,
      oldValue: parseJson<unknown>(row.old_value),
      newValue: parseJson<unknown>(row.new_value),
    };
    return {
      id: row.id,
      ts: row.ts,
      actorKind: row.actor_kind as Actor['kind'],
      actorName: row.actor_name,
      action: parsed.action,
      targetTable: parsed.targetTable,
      targetId: parsed.targetId,
      field: parsed.field,
      oldValue: parsed.oldValue,
      newValue: parsed.newValue,
      status: row.status as OpStatus,
      batchId: row.batch_id,
      revertOf: row.revert_of,
      revertedBy: row.reverted_by,
      redoOf: row.redo_of ?? null,
      summary: this.describeOpRow(row, tagMap),
    };
  }

  private describeOpRow(row: OpRow, tagMap?: Map<string, TagSchema>): string {
    if (row.revert_of !== null) {
      const original = this.getOpRow(row.revert_of);
      if (original && original.revert_of === null) {
        return `Undo of #${row.revert_of}: ${this.describeBasicOp(original, tagMap)}`;
      }
      return `Undo of #${row.revert_of}`;
    }
    if (row.redo_of !== null) {
      return `Redo of #${row.redo_of}: ${this.describeBasicOp(row, tagMap)}`;
    }
    return this.describeBasicOp(row, tagMap);
  }

  private describeBasicOp(row: OpRow, tagMap?: Map<string, TagSchema>): string {
    const actor = row.actor_kind === 'human' ? 'You' : `Agent ${row.actor_name}`;
    const oldValue = parseJson<unknown>(row.old_value);
    const newValue = parseJson<unknown>(row.new_value);
    const tags = tagMap ?? new Map(this.listTags().map((t) => [t.name, t]));
    switch (row.action as OpAction) {
      case 'update_field': {
        const entity = this.db
          .prepare('SELECT e.tag, b.text AS name FROM entities e JOIN blocks b ON b.id = e.id WHERE e.id = ?')
          .get(row.target_id) as { tag: string; name: string } | undefined;
        const tagName = entity?.tag ?? '';
        const fieldDef = tags.get(tagName)?.fields.find((f) => f.key === row.field);
        const fieldLabel = fieldDef?.label ?? row.field ?? 'field';
        const subject = entity ? `#${entity.tag} "${truncate(entity.name, 36)}"` : row.target_id;
        return `${actor} changed ${fieldLabel} of ${subject} from ${formatValue(oldValue)} to ${formatValue(newValue)}`;
      }
      case 'create_entity': {
        const snap = (newValue ?? oldValue) as { tag?: string; text?: string } | null;
        return `${actor} created #${snap?.tag ?? 'entity'} "${truncate(String(snap?.text ?? row.target_id), 40)}"`;
      }
      case 'create_block': {
        const snap = newValue as { kind?: string; text?: string } | null;
        const label = snap?.text ? `"${truncate(snap.text, 40)}"` : row.target_id;
        return `${actor} added a ${snap?.kind ?? 'block'} ${label}`;
      }
      case 'update_block': {
        const block = this.db.prepare('SELECT text FROM blocks WHERE id = ?').get(row.target_id) as { text: string } | undefined;
        const currentText = block?.text ?? '';
        if (row.field === 'tag') {
          const before = readTagChange(oldValue).tag;
          const after = readTagChange(newValue).tag;
          if (before && after) return `${actor} changed ${row.target_id} from #${before} to #${after}`;
          if (before) return `${actor} untagged "${truncate(currentText, 40)}" from #${before}`;
          if (after) return `${actor} tagged "${truncate(currentText, 40)}" as #${after}`;
          return `${actor} updated block ${row.target_id}`;
        }
        if (row.field === 'kind') return `${actor} changed block type from ${String(oldValue)} to ${String(newValue)}`;
        if (row.field === 'text') {
          const beforeSpec = parseAttachment(String(oldValue ?? ''));
          const afterSpec = parseAttachment(String(newValue ?? ''));
          if (beforeSpec || afterSpec) {
            const fileName = (afterSpec ?? beforeSpec)?.fileName ?? '';
            if (beforeSpec?.version === 1 && afterSpec?.version === 2) {
              return `${actor} moved attachment "${truncate(fileName, 60)}" to blob storage`;
            }
            return `${actor} updated attachment "${truncate(fileName, 60)}"`;
          }
          return `${actor} edited "${truncate(String(oldValue ?? ''), 32)}" to "${truncate(String(newValue ?? ''), 32)}"`;
        }
        return `${actor} updated block ${row.target_id}`;
      }
      case 'delete_block': {
        const snap = oldValue as DeletedBlockValue | null;
        const descendants = snap?.blocks?.length ?? 0;
        const tail =
          descendants > 0 ? ` and ${descendants} ${descendants === 1 ? 'descendant block' : 'descendant blocks'}` : '';
        return `${actor} deleted ${snap?.tag ? `#${snap.tag} ` : 'block '}"${truncate(String(snap?.text ?? row.target_id), 40)}"${tail}`;
      }
      case 'move_block': {
        const block = this.db.prepare('SELECT text FROM blocks WHERE id = ?').get(row.target_id) as { text: string } | undefined;
        return `${actor} moved "${truncate(block?.text ?? row.target_id, 40)}"`;
      }
      case 'create_page': {
        const snap = (newValue ?? oldValue) as PageSnapshot | null;
        return `${actor} created page "${truncate(String(snap?.page?.text ?? row.target_id), 40)}"`;
      }
      case 'rename_page': {
        return `${actor} renamed page "${truncate(String(oldValue ?? ''), 32)}" to "${truncate(String(newValue ?? ''), 32)}"`;
      }
      case 'delete_page': {
        const snap = oldValue as PageSnapshot | null;
        return `${actor} deleted page "${truncate(String(snap?.page?.text ?? row.target_id), 40)}" with ${snap?.blocks?.length ?? 0} blocks`;
      }
      case 'restore_trash_page': {
        const entry = oldValue as StoredTrashEntry | null;
        return `${actor} restored page "${truncate(String(entry?.title ?? row.target_id), 40)}" from trash`;
      }
      case 'purge_trash_page': {
        const entry = oldValue as StoredTrashEntry | null;
        return `${actor} permanently deleted page "${truncate(String(entry?.title ?? row.target_id), 40)}" from trash`;
      }
      case 'move_page': {
        const page = this.db.prepare("SELECT text FROM blocks WHERE id = ? AND kind = 'page'").get(row.target_id) as
          | { text: string }
          | undefined;
        const title = truncate(page?.text ?? row.target_id, 40);
        const move = newValue as PageMoveValue | null;
        if (move?.direction) return `${actor} moved page "${title}" ${move.direction}`;
        if (!move?.parentId) return `${actor} moved page "${title}" to top level`;
        const parent = this.db.prepare("SELECT text FROM blocks WHERE id = ? AND kind = 'page'").get(move.parentId) as
          | { text: string }
          | undefined;
        return `${actor} moved page "${title}" under "${truncate(parent?.text ?? move.parentId, 40)}"`;
      }
      case 'update_tag_schema': {
        const before = oldValue as { fields?: unknown[] } | null;
        const after = newValue as { fields?: unknown[] } | null;
        return `${actor} updated the fields of #${row.target_id} (${before?.fields?.length ?? 0} to ${after?.fields?.length ?? 0} fields)`;
      }
      case 'rename_tag': {
        const before = oldValue as RenameTagValue | null;
        const after = newValue as RenameTagValue | null;
        return `${actor} renamed tag #${before?.name ?? row.target_id} to #${after?.name ?? row.target_id}`;
      }
      case 'delete_tag': {
        const snapshot = oldValue as DeletedTagValue | null;
        const blockCount = snapshot?.blocks?.length ?? 0;
        const entityCount = snapshot?.entities?.length ?? 0;
        return `${actor} deleted tag #${snapshot?.tag?.name ?? row.target_id} with ${blockCount} ${
          blockCount === 1 ? 'block' : 'blocks'
        } and ${entityCount} ${entityCount === 1 ? 'entity' : 'entities'}`;
      }
      case 'update_tag_meta': {
        const before = oldValue as TagMetaValue | null;
        const after = newValue as TagMetaValue | null;
        const changes: string[] = [];
        if (before?.icon !== after?.icon) changes.push(`icon from ${before?.icon ?? '?'} to ${after?.icon ?? '?'}`);
        if (before?.color !== after?.color) changes.push(`color from ${before?.color ?? '?'} to ${after?.color ?? '?'}`);
        return `${actor} changed #${row.target_id} ${changes.join(' and ') || 'appearance'}`;
      }
      case 'bulk_update_field': {
        const payload = (newValue ?? oldValue) as BulkUpdateFieldValue | null;
        const ids = payload?.entityIds ?? [];
        const def = payload?.tag ? tags.get(payload.tag)?.fields.find((field) => field.key === payload.fieldKey) : undefined;
        const label = def?.label ?? payload?.fieldKey ?? row.field ?? 'field';
        const shown = payload && ids.length > 0 ? payload.values?.[ids[0]] : undefined;
        return `${actor} set ${label} to ${formatValue(shown)} on ${ids.length} ${ids.length === 1 ? 'entity' : 'entities'}`;
      }
      case 'bulk_set_tag': {
        const payload = newValue as BulkSetTagValue | null;
        const count = payload?.changes?.length ?? 0;
        const noun = count === 1 ? 'entity' : 'entities';
        if (payload?.newTag) return `${actor} set the tag of ${count} ${noun} to #${payload.newTag}`;
        return `${actor} removed the tag from ${count} ${noun}`;
      }
      case 'bulk_delete_entities': {
        const snapshot = oldValue as BulkDeleteEntitiesValue | null;
        const entityCount = snapshot?.entities?.length ?? 0;
        const blockCount = snapshot?.blocks?.length ?? 0;
        return `${actor} deleted ${entityCount} ${entityCount === 1 ? 'entity' : 'entities'} and ${blockCount} ${
          blockCount === 1 ? 'block' : 'blocks'
        }`;
      }
      case 'add_comment': {
        const comment = (newValue ?? oldValue) as Comment | null;
        const page = this.db.prepare("SELECT text FROM blocks WHERE id = ? AND kind = 'page'").get(row.target_id) as
          | { text: string }
          | undefined;
        return `${actor} commented on page "${truncate(page?.text ?? row.target_id, 40)}": "${truncate(
          String(comment?.body ?? ''),
          40,
        )}"`;
      }
      case 'restore_version': {
        const restored = newValue as RestoreVersionValue | null;
        return `${actor} restored version "${truncate(String(restored?.versionName ?? row.target_id), 60)}"`;
      }
      case 'create_saved_view': {
        const view = (newValue ?? oldValue) as SavedView | null;
        const tag = view?.tag ? ` for #${view.tag}` : '';
        return `${actor} created saved view "${truncate(String(view?.name ?? row.target_id), 60)}"${tag}`;
      }
      case 'delete_saved_view': {
        const view = (oldValue ?? newValue) as SavedView | null;
        const tag = view?.tag ? ` for #${view.tag}` : '';
        return `${actor} deleted saved view "${truncate(String(view?.name ?? row.target_id), 60)}"${tag}`;
      }
      default:
        return `${actor} changed ${row.target_id}`;
    }
  }

  private mapOpWithoutSummary(row: OpRow): OpLike {
    return {
      action: row.action as OpAction,
      targetTable: row.target_table,
      targetId: row.target_id,
      field: row.field,
      oldValue: parseJson<unknown>(row.old_value),
      newValue: parseJson<unknown>(row.new_value),
    };
  }

  private applyDirection(op: OpLike, direction: 'forward' | 'backward'): void {
    const value = direction === 'forward' ? op.newValue : op.oldValue;
    switch (op.action) {
      case 'create_entity': {
        if (direction === 'forward') {
          const snap = op.newValue as {
            parentId: string;
            position: number;
            kind: ContentBlockKind;
            text: string;
            tag: string;
            fields?: Record<string, unknown>;
          };
          this.ensureTag(snap.tag);
          this.db
            .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
            .run(op.targetId, snap.parentId, snap.position, snap.kind, snap.text, snap.tag);
          this.db
            .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
            .run(
              op.targetId,
              snap.tag,
              JSON.stringify(withoutComputedFields(this.getTag(snap.tag), snap.fields ?? {})),
            );
        } else {
          this.assertNoChildBlocksForCreationUndo(op.targetId);
          this.db.prepare('DELETE FROM blocks WHERE id = ?').run(op.targetId);
        }
        break;
      }
      case 'update_field': {
        const row = this.db
          .prepare('SELECT tag, fields_json FROM entities WHERE id = ?')
          .get(op.targetId) as { tag: string; fields_json: string } | undefined;
        if (!row) throw new Error(`Entity not found: ${op.targetId}`);
        const targetDef = this.getTag(row.tag)?.fields.find((def) => def.key === op.field);
        if (targetDef && isComputedField(targetDef)) break;
        const fields = parseJson<Record<string, unknown>>(row.fields_json) ?? {};
        fields[op.field ?? ''] = value;
        this.db.prepare('UPDATE entities SET fields_json = ? WHERE id = ?').run(JSON.stringify(fields), op.targetId);
        break;
      }
      case 'create_block': {
        if (direction === 'forward') {
          const snap = op.newValue as {
            parentId: string;
            position: number;
            kind: ContentBlockKind;
            text: string;
            tag: string | null;
            fields?: Record<string, unknown>;
          };
          if (snap.tag) this.ensureTag(snap.tag);
          this.db
            .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
            .run(op.targetId, snap.parentId, snap.position, snap.kind, snap.text, snap.tag);
          if (snap.tag) {
            const fields = withoutComputedFields(
              this.getTag(snap.tag),
              snap.fields ?? defaultFieldsFor(this.getTagOrThrow(snap.tag)),
            );
            this.db
              .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
              .run(op.targetId, snap.tag, JSON.stringify(fields));
          }
        } else {
          this.assertNoChildBlocksForCreationUndo(op.targetId);
          this.db.prepare('DELETE FROM blocks WHERE id = ?').run(op.targetId);
        }
        break;
      }
      case 'update_block': {
        if (op.field === 'tag') {
          const next = readTagChange(value);
          const newTag = next.tag;
          if (newTag) this.ensureTag(newTag);
          this.db.prepare('UPDATE blocks SET tag = ? WHERE id = ?').run(newTag, op.targetId);
          if (newTag) {
            const existing = this.db.prepare('SELECT id FROM entities WHERE id = ?').get(op.targetId) as { id: string } | undefined;
            const fields = withoutComputedFields(
              this.getTagOrThrow(newTag),
              next.fields ?? defaultFieldsFor(this.getTagOrThrow(newTag)),
            );
            const fieldsJson = JSON.stringify(fields);
            if (existing) {
              this.db.prepare('UPDATE entities SET tag = ?, fields_json = ? WHERE id = ?').run(newTag, fieldsJson, op.targetId);
            } else {
              this.db
                .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
                .run(op.targetId, newTag, fieldsJson);
            }
          } else {
            this.db.prepare('DELETE FROM entities WHERE id = ?').run(op.targetId);
          }
        } else if (op.field === 'text' || op.field === 'kind') {
          const column = op.field === 'text' ? 'text' : 'kind';
          this.db.prepare(`UPDATE blocks SET ${column} = ? WHERE id = ?`).run(value as string, op.targetId);
        } else {
          throw new Error(`Unsupported block field: ${op.field}`);
        }
        break;
      }
      case 'delete_block': {
        if (direction === 'forward') {
          this.db.prepare('DELETE FROM blocks WHERE id = ?').run(op.targetId);
        } else {
          const snap = op.oldValue as DeletedBlockValue;
          if (snap.tag) this.ensureTag(snap.tag);
          this.db
            .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
            .run(op.targetId, snap.parentId, snap.position, snap.kind, snap.text, snap.tag);
          if (snap.tag) {
            this.db
              .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
              .run(
                op.targetId,
                snap.tag,
                JSON.stringify(withoutComputedFields(this.getTag(snap.tag), snap.fields ?? {})),
              );
          }
          // Newer delete ops carry the rest of the deleted subtree. Restore it
          // parent before child, with each tagged block's exact stored fields.
          for (const block of snap.blocks ?? []) {
            if (block.tag) this.ensureTag(block.tag);
            this.db
              .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
              .run(block.id, block.parentId, block.position, block.kind, block.text, block.tag);
            if (block.tag) {
              const fields = withoutComputedFields(this.getTag(block.tag), block.fields ?? {});
              this.db
                .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
                .run(block.id, block.tag, JSON.stringify(fields));
            }
          }
        }
        break;
      }
      case 'move_block': {
        const move = value as { parentId: string | null; position: number };
        this.db
          .prepare('UPDATE blocks SET parent_id = ?, position = ? WHERE id = ?')
          .run(move.parentId, move.position, op.targetId);
        break;
      }
      case 'move_page': {
        const move = value as PageMoveValue | null;
        if (!move || !Number.isFinite(Number(move.position))) throw new Error('Invalid page move');
        const result = this.db
          .prepare("UPDATE blocks SET page_parent_id = ?, position = ? WHERE id = ? AND kind = 'page'")
          .run(move.parentId ?? null, move.position, op.targetId);
        if (Number(result.changes) === 0) throw new Error(`Page not found: ${op.targetId}`);
        for (const sibling of move.siblings ?? []) {
          this.db
            .prepare("UPDATE blocks SET position = ? WHERE id = ? AND kind = 'page'")
            .run(sibling.position, sibling.id);
        }
        break;
      }
      case 'create_page': {
        if (direction === 'forward') {
          const snap = op.newValue as PageSnapshot;
          this.db
            .prepare(
              "INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, ?, ?, 'page', ?, NULL)",
            )
            .run(op.targetId, snap.parentId ?? null, snap.page.position, snap.page.text);
          for (const block of snap.blocks) {
            if (block.tag) this.ensureTag(block.tag);
            this.db
              .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
              .run(block.id, block.parentId, block.position, block.kind, block.text, block.tag);
            if (block.tag) {
              const fields = withoutComputedFields(
                this.getTag(block.tag),
                block.fields ?? defaultFieldsFor(this.getTagOrThrow(block.tag)),
              );
              this.db
                .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
                .run(block.id, block.tag, JSON.stringify(fields));
            }
          }
        } else {
          this.rejectPageWithChildren(op.targetId);
          const snap = op.newValue as PageSnapshot | null;
          const createdIds = new Set((snap?.blocks ?? []).map((block) => block.id));
          const laterBlocks = [...this.collectDescendants(op.targetId, this.loadAllBlocks()).keys()].filter(
            (id) => !createdIds.has(id),
          );
          if (laterBlocks.length > 0) {
            throw new Error(
              'Cannot undo creating this page while it has blocks added later. Undo the changes that added them first.',
            );
          }
          this.db.prepare('DELETE FROM blocks WHERE id = ?').run(op.targetId);
        }
        break;
      }
      case 'rename_page': {
        const result = this.db
          .prepare("UPDATE blocks SET text = ? WHERE id = ? AND kind = 'page'")
          .run(String(value ?? ''), op.targetId);
        if (Number(result.changes) === 0) throw new Error(`Page not found: ${op.targetId}`);
        break;
      }
      case 'delete_page': {
        if (direction === 'forward') {
          this.rejectPageWithChildren(op.targetId);
          this.db.prepare('DELETE FROM blocks WHERE id = ?').run(op.targetId);
        } else {
          const snap = op.oldValue as PageSnapshot;
          this.db
            .prepare(
              "INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, ?, ?, 'page', ?, NULL)",
            )
            .run(op.targetId, snap.parentId ?? null, snap.page.position, snap.page.text);
          for (const block of snap.blocks) {
            if (block.tag) this.ensureTag(block.tag);
            this.db
              .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
              .run(block.id, block.parentId, block.position, block.kind, block.text, block.tag);
            if (block.tag) {
              const fields = withoutComputedFields(
                this.getTag(block.tag),
                block.fields ?? defaultFieldsFor(this.getTagOrThrow(block.tag)),
              );
              this.db
                .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
                .run(block.id, block.tag, JSON.stringify(fields));
            }
          }
        }
        break;
      }
      case 'restore_trash_page': {
        const entry = normalizeTrashEntry(op.oldValue);
        if (!entry) throw new Error('Invalid trash entry.');
        if (direction === 'forward') {
          const collision = this.db.prepare('SELECT id FROM blocks WHERE id = ?').get(entry.pageId);
          if (collision) throw new Error(`Cannot restore page because its id is already in use: ${entry.pageId}`);
          this.validateSnapshotAttachmentBlocks(entry.snapshot.blocks);
          this.insertPageFromSnapshot(entry.pageId, entry.snapshot);
          this.removeTrashEntry(entry.pageId);
        } else {
          if (!this.getPageRow(entry.pageId)) throw new Error(`Page not found: ${entry.pageId}`);
          this.rejectPageWithChildren(entry.pageId);
          const createdIds = new Set(entry.snapshot.blocks.map((block) => block.id));
          const laterBlocks = [...this.collectDescendants(entry.pageId, this.loadAllBlocks()).keys()].filter(
            (id) => !createdIds.has(id),
          );
          if (laterBlocks.length > 0) {
            throw new Error(
              'Cannot undo creating this page while it has blocks added later. Undo the changes that added them first.',
            );
          }
          this.db.prepare('DELETE FROM blocks WHERE id = ?').run(entry.pageId);
          this.writeTrashEntry(entry);
        }
        break;
      }
      case 'purge_trash_page': {
        const entry = normalizeTrashEntry(op.oldValue);
        if (!entry) throw new Error('Invalid trash entry.');
        if (direction === 'forward') this.removeTrashEntry(entry.pageId);
        else this.writeTrashEntry(entry);
        break;
      }
      case 'update_tag_schema': {
        const payload = value as { fields: FieldDef[]; entities?: Record<string, Record<string, unknown>> } | null;
        if (!payload || !Array.isArray(payload.fields)) throw new Error('Invalid tag schema change');
        const result = this.db
          .prepare('UPDATE tags SET schema_json = ? WHERE name = ?')
          .run(JSON.stringify(payload.fields), op.targetId);
        if (Number(result.changes) === 0) throw new Error(`Tag not found: #${op.targetId}`);
        const schema = this.getTagOrThrow(op.targetId);
        const defaults = defaultFieldsFor(schema);
        const snapshots = payload.entities ?? {};
        const rows = this.db
          .prepare('SELECT id, fields_json FROM entities WHERE tag = ?')
          .all(op.targetId) as unknown as EntityRow[];
        for (const row of rows) {
          const base = snapshots[row.id] ?? (parseJson<Record<string, unknown>>(row.fields_json) ?? {});
          const next: Record<string, unknown> = {};
          for (const def of payload.fields) {
            if (isComputedField(def)) continue;
            const val = base[def.key];
            if (val === undefined) next[def.key] = defaults[def.key];
            else {
              try {
                next[def.key] = coerceFieldValue(def, val);
              } catch {
                next[def.key] = defaults[def.key];
              }
            }
          }
          this.db.prepare('UPDATE entities SET fields_json = ? WHERE id = ?').run(JSON.stringify(next), row.id);
        }
        break;
      }
      case 'rename_tag': {
        const target = value as RenameTagValue | null;
        const source = (direction === 'forward' ? op.oldValue : op.newValue) as RenameTagValue | null;
        if (!target?.name || !source?.name) throw new Error('Invalid tag rename');
        this.renameTagReferences(source.name, target.name);
        if (Array.isArray(target.schemas)) {
          const updateSchema = this.db.prepare('UPDATE tags SET schema_json = ? WHERE name = ?');
          for (const snapshot of target.schemas) {
            if (!snapshot || typeof snapshot.tag !== 'string' || !Array.isArray(snapshot.fields)) continue;
            updateSchema.run(JSON.stringify(snapshot.fields), snapshot.tag);
          }
        }
        break;
      }
      case 'delete_tag': {
        const snapshot = op.oldValue as DeletedTagValue | null;
        if (!snapshot?.tag || !Array.isArray(snapshot.blocks) || !Array.isArray(snapshot.entities)) {
          throw new Error('Invalid deleted tag snapshot');
        }
        if (direction === 'forward') {
          const name = snapshot.tag.name;
          this.db.prepare('UPDATE blocks SET tag = NULL WHERE tag = ?').run(name);
          this.db.prepare('DELETE FROM entities WHERE tag = ?').run(name);
          this.db.prepare('DELETE FROM saved_views WHERE tag = ?').run(name);
          this.db.prepare('DELETE FROM tags WHERE name = ?').run(name);
        } else {
          if (this.getTag(snapshot.tag.name)) throw new Error(`A tag named #${snapshot.tag.name} already exists`);
          this.db
            .prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)')
            .run(snapshot.tag.name, snapshot.tag.icon, snapshot.tag.color, JSON.stringify(snapshot.tag.fields));
          for (const block of snapshot.blocks) {
            const existing = this.db.prepare('SELECT id FROM blocks WHERE id = ?').get(block.id);
            if (!existing) continue;
            this.db.prepare('UPDATE blocks SET tag = ? WHERE id = ?').run(snapshot.tag.name, block.id);
          }
          for (const entity of snapshot.entities) {
            const existing = this.db.prepare('SELECT id FROM blocks WHERE id = ?').get(entity.id);
            if (!existing) continue;
            const fields = withoutComputedFields(this.getTag(snapshot.tag.name), entity.fields ?? {});
            this.db
              .prepare('INSERT OR REPLACE INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
              .run(entity.id, snapshot.tag.name, JSON.stringify(fields));
          }
          if (Array.isArray(snapshot.savedViews)) {
            for (const savedView of snapshot.savedViews) {
              this.insertSavedViewRecord(savedView, true);
            }
          }
        }
        break;
      }
      case 'update_tag_meta': {
        const meta = value as TagMetaValue | null;
        if (!meta || typeof meta.icon !== 'string' || typeof meta.color !== 'string') {
          throw new Error('Invalid tag appearance');
        }
        const result = this.db.prepare('UPDATE tags SET icon = ?, color = ? WHERE name = ?').run(meta.icon, meta.color, op.targetId);
        if (Number(result.changes) === 0) throw new Error(`Tag not found: #${op.targetId}`);
        break;
      }
      case 'bulk_update_field': {
        const payload = value as BulkUpdateFieldValue | null;
        if (!payload || typeof payload.fieldKey !== 'string' || !Array.isArray(payload.entityIds) || !payload.values) {
          throw new Error('Invalid bulk field change');
        }
        for (const entityId of payload.entityIds) {
          const row = this.db.prepare('SELECT tag, fields_json FROM entities WHERE id = ?').get(entityId) as
            | { tag: string; fields_json: string }
            | undefined;
          if (!row) throw new Error(`Entity not found: ${entityId}`);
          const fields = parseJson<Record<string, unknown>>(row.fields_json) ?? {};
          fields[payload.fieldKey] = payload.values[entityId];
          this.db.prepare('UPDATE entities SET fields_json = ? WHERE id = ?').run(JSON.stringify(fields), entityId);
        }
        break;
      }
      case 'bulk_set_tag': {
        const payload = value as BulkSetTagValue | null;
        if (!payload || !Array.isArray(payload.changes)) throw new Error('Invalid bulk tag change');
        for (const change of payload.changes) {
          const block = this.db.prepare('SELECT id FROM blocks WHERE id = ?').get(change.id) as { id: string } | undefined;
          if (!block) throw new Error(`Block not found: ${change.id}`);
          if (change.tag) {
            this.ensureTag(change.tag);
            this.db.prepare('UPDATE blocks SET tag = ? WHERE id = ?').run(change.tag, change.id);
            const fields = withoutComputedFields(
              this.getTagOrThrow(change.tag),
              change.fields ?? defaultFieldsFor(this.getTagOrThrow(change.tag)),
            );
            const fieldsJson = JSON.stringify(fields);
            const existing = this.db.prepare('SELECT id FROM entities WHERE id = ?').get(change.id) as { id: string } | undefined;
            if (existing) {
              this.db.prepare('UPDATE entities SET tag = ?, fields_json = ? WHERE id = ?').run(change.tag, fieldsJson, change.id);
            } else {
              this.db
                .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
                .run(change.id, change.tag, fieldsJson);
            }
          } else {
            this.db.prepare('UPDATE blocks SET tag = NULL WHERE id = ?').run(change.id);
            this.db.prepare('DELETE FROM entities WHERE id = ?').run(change.id);
          }
        }
        break;
      }
      case 'bulk_delete_entities': {
        if (direction === 'forward') {
          const snapshot = op.oldValue as BulkDeleteEntitiesValue | null;
          if (!snapshot || !Array.isArray(snapshot.blocks)) throw new Error('Invalid bulk delete snapshot');
          for (const block of [...snapshot.blocks].reverse()) {
            this.db.prepare('DELETE FROM blocks WHERE id = ?').run(block.id);
          }
        } else {
          const snapshot = op.oldValue as BulkDeleteEntitiesValue | null;
          if (!snapshot || !Array.isArray(snapshot.blocks) || !Array.isArray(snapshot.entities)) {
            throw new Error('Invalid bulk delete snapshot');
          }
          for (const block of snapshot.blocks) {
            if (block.tag) this.ensureTag(block.tag);
            this.db
              .prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)')
              .run(block.id, block.parentId, block.position, block.kind, block.text, block.tag);
          }
          for (const entity of snapshot.entities) {
            const tag = this.getTagOrThrow(entity.tag);
            this.db
              .prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)')
              .run(entity.id, entity.tag, JSON.stringify(withoutComputedFields(tag, entity.fields ?? {})));
          }
        }
        break;
      }
      case 'add_comment': {
        const comment = op.newValue as Comment | null;
        if (
          !comment ||
          typeof comment.id !== 'string' ||
          typeof comment.pageId !== 'string' ||
          typeof comment.author !== 'string' ||
          typeof comment.body !== 'string' ||
          typeof comment.createdAt !== 'string'
        ) {
          throw new Error('Invalid comment change');
        }
        if (direction === 'forward') {
          this.db
            .prepare('INSERT OR REPLACE INTO comments (id, page_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(comment.id, comment.pageId, comment.author, comment.body, comment.createdAt);
        } else {
          this.db.prepare('DELETE FROM comments WHERE id = ?').run(comment.id);
        }
        break;
      }
      case 'create_saved_view': {
        if (direction === 'forward') {
          const view = parseSavedView(op.newValue);
          if (!view || view.id !== op.targetId) throw new Error('Invalid saved view.');
          this.insertSavedViewRecord(view);
        } else {
          this.db.prepare('DELETE FROM saved_views WHERE id = ?').run(op.targetId);
        }
        break;
      }
      case 'delete_saved_view': {
        if (direction === 'forward') {
          this.db.prepare('DELETE FROM saved_views WHERE id = ?').run(op.targetId);
        } else {
          const view = parseSavedView(op.oldValue);
          if (!view || view.id !== op.targetId) throw new Error('Invalid saved view.');
          this.insertSavedViewRecord(view);
        }
        break;
      }
      case 'restore_version': {
        const restore = value as RestoreVersionValue | null;
        if (!restore?.snapshot) throw new Error('Invalid version restore');
        this.applyContentSnapshot(restore.snapshot);
        break;
      }
      default:
        throw new Error(`Unsupported op action: ${op.action}`);
    }
  }

  /** Undoing a creation must not cascade away blocks that later changes added. */
  private assertNoChildBlocksForCreationUndo(blockId: string): void {
    const child = this.db.prepare('SELECT id FROM blocks WHERE parent_id = ? LIMIT 1').get(blockId) as
      | { id: string }
      | undefined;
    if (child) {
      throw new Error(
        'Cannot undo creating this block while it has child blocks. Undo the changes that added its children first.',
      );
    }
  }

  listOps(limit = 100): OpRecord[] {
    const clamped = Math.max(1, Math.min(Math.floor(Number(limit) || 100), 5000));
    const rows = this.db
      .prepare('SELECT * FROM op_log ORDER BY id DESC LIMIT ?')
      .all(clamped) as unknown as OpRow[];
    const tagMap = new Map(this.listTags().map((t) => [t.name, t]));
    return rows.map((row) => this.mapOpRow(row, tagMap));
  }

  getOp(id: number): OpRecord | null {
    const row = this.getOpRow(id);
    return row ? this.mapOpRow(row) : null;
  }

  getRevision(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS rev FROM op_log').get() as { rev: number };
    return Number(row.rev);
  }

  /**
   * SQLite's per-connection data_version. It changes when another connection
   * commits to this file (including raw SQL with no op_log row) and does not
   * change for this connection's own writes.
   */
  getDataVersion(): number {
    const row = this.db.prepare('PRAGMA data_version').get() as { data_version: number };
    return Number(row.data_version);
  }

  /** Cheap poll token for edits from other connections and this connection. */
  getChangeStamp(): NotebookChangeStamp {
    const dataVersion = this.getDataVersion();
    return { revision: this.getRevision(), dataVersion };
  }

  approveOp(opId: number): OpRecord {
    const approved = this.tx(() => {
      const row = this.getOpRow(opId);
      if (!row) throw new Error(`Change not found: #${opId}`);
      if (row.status !== 'pending') throw new Error(`Change #${opId} is ${row.status}, not pending`);
      this.applyDirection(this.mapOpWithoutSummary(row), 'forward');
      this.db.prepare("UPDATE op_log SET status = 'applied' WHERE id = ?").run(opId);
      return this.getOp(opId)!;
    });
    // Approval applies a pending change without adding a new op_log id, so
    // neither revision nor data_version moves. Cached reads must miss anyway.
    this.contentEpoch += 1;
    return approved;
  }

  rejectOp(opId: number): OpRecord {
    return this.tx(() => {
      const row = this.getOpRow(opId);
      if (!row) throw new Error(`Change not found: #${opId}`);
      if (row.status !== 'pending') throw new Error(`Change #${opId} is ${row.status}, not pending`);
      this.db.prepare("UPDATE op_log SET status = 'rejected' WHERE id = ?").run(opId);
      return this.getOp(opId)!;
    });
  }

  undoOp(opId: number, actor: Actor = HUMAN): OpRecord {
    return this.tx(() => {
      const row = this.getOpRow(opId);
      if (!row) throw new Error(`Change not found: #${opId}`);
      if (row.revert_of !== null) throw new Error('An undo change cannot itself be undone');
      if (row.status !== 'applied') throw new Error(`Change #${opId} is ${row.status}; only applied changes can be undone`);
      const op = this.mapOpWithoutSummary(row);
      const inverseId = this.insertOp({
        actor,
        action: op.action,
        targetTable: op.targetTable,
        targetId: op.targetId,
        field: op.field,
        oldValue: op.newValue,
        newValue: op.oldValue,
        status: 'applied',
        batchId: randomUUID(),
        revertOf: opId,
      });
      this.applyDirection(op, 'backward');
      if (op.action === 'delete_page') this.removeTrashEntry(op.targetId);
      this.db.prepare("UPDATE op_log SET status = 'reverted', reverted_by = ? WHERE id = ?").run(inverseId, opId);
      return this.getOp(inverseId)!;
    });
  }

  /**
   * Re-apply an applied undo row by appending a fresh applied op that points at
   * it through redoOf. The redo row has the original before/after payload, so
   * undoOp can undo it again. An undo row is redoable only while it is still
   * applied, its original op is still reverted by it, and no newer normal edit
   * has been applied after it. Undo/redo rows themselves do not clear redo.
   */
  redoOp(undoOpId: number, actor: Actor = HUMAN): OpRecord {
    return this.tx(() => {
      const row = this.getOpRow(undoOpId);
      if (!row) throw new Error(`Change not found: #${undoOpId}`);
      if (row.revert_of === null) {
        throw new Error(`Change #${undoOpId} is not an undo change; only an applied undo change can be redone`);
      }
      if (row.status !== 'applied') {
        throw new Error(`Undo change #${undoOpId} is ${row.status}; only an applied undo change can be redone`);
      }
      const newer = this.db
        .prepare(
          "SELECT id FROM op_log WHERE id > ? AND status = 'applied' AND revert_of IS NULL AND redo_of IS NULL ORDER BY id DESC LIMIT 1",
        )
        .get(undoOpId) as { id: number } | undefined;
      if (newer) {
        throw new Error(`Undo change #${undoOpId} is stale: change #${newer.id} was applied after it. Undo or redo in order.`);
      }
      const original = this.getOpRow(row.revert_of);
      if (!original || original.status !== 'reverted' || original.reverted_by !== undoOpId) {
        throw new Error(`Undo change #${undoOpId} is stale: its original change is no longer reverted by it`);
      }
      const already = this.db.prepare('SELECT id FROM op_log WHERE redo_of = ? LIMIT 1').get(undoOpId) as
        | { id: number }
        | undefined;
      if (already) throw new Error(`Undo change #${undoOpId} has already been redone as #${already.id}`);
      const op = this.mapOpWithoutSummary(original);
      const redoId = this.insertOp({
        actor,
        action: op.action,
        targetTable: op.targetTable,
        targetId: op.targetId,
        field: op.field,
        oldValue: op.oldValue,
        newValue: op.newValue,
        status: 'applied',
        batchId: randomUUID(),
        redoOf: undoOpId,
      });
      this.applyDirection(op, 'forward');
      if (op.action === 'delete_page') this.restoreTrashEntryFromSnapshot(op.targetId, op.oldValue as PageSnapshot);
      this.db.prepare("UPDATE op_log SET status = 'reverted', reverted_by = ? WHERE id = ?").run(redoId, undoOpId);
      return this.getOp(redoId)!;
    });
  }

  /* ------------------------------------------------------------------ */
  /* state + export                                                      */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /* deleted-page trash content                                          */
  /* ------------------------------------------------------------------ */

  private readTrashEntry(pageId: string): StoredTrashEntry | null {
    const row = this.db
      .prepare('SELECT page_id, title, deleted_at, snapshot_json FROM trash_pages WHERE page_id = ?')
      .get(pageId) as
      | { page_id: string; title: string; deleted_at: string; snapshot_json: string }
      | undefined;
    if (!row) return null;
    return normalizeTrashEntry({
      pageId: row.page_id,
      title: row.title,
      deletedAt: row.deleted_at,
      snapshot: parseJson<unknown>(row.snapshot_json),
    });
  }

  private readTrashRecords(): StoredTrashEntry[] {
    const rows = this.db
      .prepare('SELECT page_id, title, deleted_at, snapshot_json FROM trash_pages ORDER BY deleted_at DESC, page_id ASC')
      .all() as unknown as Array<{ page_id: string; title: string; deleted_at: string; snapshot_json: string }>;
    return rows
      .map((row) =>
        normalizeTrashEntry({
          pageId: row.page_id,
          title: row.title,
          deletedAt: row.deleted_at,
          snapshot: parseJson<unknown>(row.snapshot_json),
        }),
      )
      .filter((entry): entry is StoredTrashEntry => entry !== null)
      .sort(compareTrashEntries);
  }

  private writeTrashEntry(entry: StoredTrashEntry): void {
    const normalized = normalizeTrashEntry(entry);
    if (!normalized) throw new Error('Invalid trash entry.');
    this.db
      .prepare(
        `INSERT INTO trash_pages (page_id, title, deleted_at, snapshot_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(page_id) DO UPDATE SET
           title = excluded.title,
           deleted_at = excluded.deleted_at,
           snapshot_json = excluded.snapshot_json`,
      )
      .run(
        normalized.pageId,
        normalized.title,
        normalized.deletedAt,
        canonicalTrashSnapshot(normalized.snapshot),
      );
  }

  private removeTrashEntry(pageId: string): void {
    this.db.prepare('DELETE FROM trash_pages WHERE page_id = ?').run(pageId);
  }

  listTrash(): TrashEntry[] {
    const rows = this.db
      .prepare('SELECT page_id, title, deleted_at FROM trash_pages ORDER BY deleted_at DESC, page_id ASC')
      .all() as unknown as Array<{ page_id: string; title: string; deleted_at: string }>;
    return rows.map((row) => ({ pageId: row.page_id, title: row.title, deletedAt: row.deleted_at }));
  }

  private logTrashChange(
    actor: Actor,
    action: 'restore_trash_page' | 'purge_trash_page',
    entry: StoredTrashEntry,
  ): void {
    const normalized = normalizeTrashEntry(entry);
    if (!normalized) throw new Error('Invalid trash entry.');
    const op = {
      action,
      targetTable: 'trash_pages',
      targetId: normalized.pageId,
      field: null,
      oldValue: normalized,
      newValue: null,
    } as const;
    this.insertOp({
      actor,
      ...op,
      status: 'applied',
      batchId: randomUUID(),
    });
    this.applyDirection(op, 'forward');
  }

  restoreTrashPage(pageId: string, actor: Actor = HUMAN): PageInfo {
    return this.tx(() => {
      const entry = this.readTrashEntry(pageId);
      if (!entry) throw new Error(`Trash entry not found: ${pageId}`);
      const existing = this.getPageRow(pageId);
      if (existing) {
        this.logTrashChange(actor, 'purge_trash_page', entry);
        return this.mapPageRow(existing);
      }
      this.logTrashChange(actor, 'restore_trash_page', entry);
      return this.mapPageRow(this.requirePageRow(pageId));
    });
  }

  purgeTrashPage(pageId: string, actor: Actor = HUMAN): void {
    this.tx(() => {
      const entry = this.readTrashEntry(pageId);
      if (!entry) throw new Error(`Trash entry not found: ${pageId}`);
      this.logTrashChange(actor, 'purge_trash_page', entry);
    });
  }

  /** A redone page delete should be recoverable from Trash again. */
  private restoreTrashEntryFromSnapshot(pageId: string, snapshot: PageSnapshot): void {
    const entry = normalizeTrashEntry({
      pageId,
      title: snapshot.page.text,
      deletedAt: new Date().toISOString(),
      snapshot,
    });
    if (!entry) throw new Error('Invalid trash entry.');
    this.writeTrashEntry(entry);
  }

  private exportTrashEntries(): StoredTrashEntry[] {
    return sortTrashEntries(this.readTrashRecords());
  }

  getSyncStateValues(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM sync_state').all() as unknown as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  setSyncStateValues(values: Record<string, string | null>): void {
    this.tx(() => {
      const upsert = this.db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      const remove = this.db.prepare('DELETE FROM sync_state WHERE key = ?');
      for (const [key, value] of Object.entries(values)) {
        if (value === null) remove.run(key);
        else upsert.run(key, value);
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* local-only named versions and restore points                        */
  /* ------------------------------------------------------------------ */

  private isVersionRecord(value: unknown): value is VersionRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Partial<VersionRecord>;
    if (
      typeof record.id !== 'string' ||
      typeof record.name !== 'string' ||
      typeof record.createdAt !== 'string' ||
      (record.kind !== 'named' && record.kind !== 'restore-point')
    ) {
      return false;
    }
    const snapshot = record.snapshot as Partial<VersionContentSnapshot> | undefined;
    return Boolean(
      snapshot &&
        typeof snapshot === 'object' &&
        Array.isArray(snapshot.tags) &&
        Array.isArray(snapshot.pages) &&
        Array.isArray(snapshot.blocks) &&
        Array.isArray(snapshot.entities) &&
        Array.isArray(snapshot.comments) &&
        Array.isArray(snapshot.connections) &&
        (snapshot.savedViews === undefined || Array.isArray(snapshot.savedViews)),
    );
  }

  private readVersionRecords(): VersionRecord[] {
    const row = this.db.prepare('SELECT value FROM sync_state WHERE key = ?').get(VERSIONS_KEY) as
      | { value: string }
      | undefined;
    if (!row) return [];
    const parsed = parseJson<unknown>(row.value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is VersionRecord => this.isVersionRecord(entry));
  }

  private writeVersionRecords(records: VersionRecord[]): void {
    if (records.length === 0) {
      this.db.prepare('DELETE FROM sync_state WHERE key = ?').run(VERSIONS_KEY);
      return;
    }
    this.db
      .prepare('INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(VERSIONS_KEY, JSON.stringify(records));
  }

  private versionInfo(record: VersionRecord): VersionInfo {
    return {
      id: record.id,
      name: record.name,
      kind: record.kind,
      createdAt: record.createdAt,
      ...(record.restoreOf ? { restoreOf: { ...record.restoreOf } } : {}),
    };
  }

  private currentContentSnapshot(): VersionContentSnapshot {
    const full = this.exportSyncSnapshot('local-version');
    return {
      tags: full.tags,
      pages: full.pages,
      blocks: full.blocks,
      entities: full.entities,
      comments: full.comments,
      connections: full.connections,
      savedViews: full.savedViews ?? [],
      blobs: full.blobs ?? [],
    };
  }

  private uniqueVersionName(base: string, records: VersionRecord[]): string {
    const taken = new Set(records.map((record) => record.name.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let index = 2; ; index += 1) {
      const candidate = `${base} (${index})`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  /** List saved version metadata, newest first. Snapshots stay in local SQLite. */
  listVersions(): VersionInfo[] {
    return this.readVersionRecords().map((record) => this.versionInfo(record));
  }

  /**
   * Save a named snapshot of all notebook content in local sync_state key
   * `versions`. Names are trimmed to 1..120 characters and unique,
   * case-insensitively. Saving a version writes no op.
   */
  saveVersion(name: string): VersionInfo {
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('Version name is required');
    if (clean.length > MAX_VERSION_NAME_LENGTH) {
      throw new Error(`Version name is too long (max ${MAX_VERSION_NAME_LENGTH} characters)`);
    }
    return this.tx(() => {
      const records = this.readVersionRecords();
      if (records.some((record) => record.name.toLowerCase() === clean.toLowerCase())) {
        throw new Error(`A version named "${clean}" already exists`);
      }
      const record: VersionRecord = {
        id: randomUUID(),
        name: clean,
        kind: 'named',
        createdAt: new Date().toISOString(),
        snapshot: this.currentContentSnapshot(),
      };
      this.writeVersionRecords([record, ...records]);
      return this.versionInfo(record);
    });
  }

  deleteVersion(versionId: string): VersionInfo {
    return this.tx(() => {
      const records = this.readVersionRecords();
      const target = records.find((record) => record.id === versionId);
      if (!target) throw new Error(`Version not found: ${versionId}`);
      this.writeVersionRecords(records.filter((record) => record.id !== versionId));
      return this.versionInfo(target);
    });
  }

  /**
   * Replace notebook content with a saved version. This first stores an
   * automatic restore point of the current content, then appends one
   * restore_version op whose old/new values are the before/after content, so
   * undoOp returns to the pre-restore content. op_log is append-only.
   */
  restoreVersion(versionId: string, actor: Actor = HUMAN): RestoreVersionResult {
    return this.tx(() => {
      const records = this.readVersionRecords();
      const target = records.find((record) => record.id === versionId);
      if (!target) throw new Error(`Version not found: ${versionId}`);
      const before = this.currentContentSnapshot();
      const restorePoint: VersionRecord = {
        id: randomUUID(),
        name: this.uniqueVersionName(`Before restoring ${target.name}`, records),
        kind: 'restore-point',
        createdAt: new Date().toISOString(),
        restoreOf: { id: target.id, name: target.name },
        snapshot: before,
      };
      const oldValue: RestoreVersionValue = {
        versionId: restorePoint.id,
        versionName: restorePoint.name,
        snapshot: before,
      };
      const newValue: RestoreVersionValue = {
        versionId: target.id,
        versionName: target.name,
        snapshot: target.snapshot,
      };
      this.writeVersionRecords([restorePoint, ...records]);
      const opId = this.insertOp({
        actor,
        action: 'restore_version',
        targetTable: 'notebook',
        targetId: target.id,
        field: null,
        oldValue,
        newValue,
        status: 'applied',
        batchId: randomUUID(),
      });
      this.applyDirection(
        { action: 'restore_version', targetTable: 'notebook', targetId: target.id, field: null, oldValue, newValue },
        'forward',
      );
      return { version: this.versionInfo(target), restorePoint: this.versionInfo(restorePoint), op: this.getOp(opId)! };
    });
  }

  /**
   * Replace every synced content row from one version snapshot. Local-only
   * state (sync config, versions) and the append-only op_log stay put. Trash
   * is synced content now, but versions intentionally preserve its current
   * rows instead of silently dropping entries restored or deleted later.
   */
  private applyContentSnapshot(snapshot: VersionContentSnapshot): void {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Invalid version snapshot');
    const { tags, pages, blocks, entities, comments, connections } = snapshot;
    if (![tags, pages, blocks, entities, comments, connections].every((list) => Array.isArray(list))) {
      throw new Error('Invalid version snapshot');
    }
    const blobs = parseSnapshotBlobs(snapshot.blobs);
    let savedViewsToRestore: SavedView[];
    const preserveSavedViews = snapshot.savedViews === undefined;
    if (preserveSavedViews) {
      // Version records written before P3-07 do not carry saved views. Do not
      // let restoring one erase views that now belong to the notebook.
      savedViewsToRestore = this.listSavedViews();
    } else {
      if (!Array.isArray(snapshot.savedViews)) throw new Error('Invalid version snapshot');
      const tagsInSnapshot = new Set(tags.map((tag) => tag?.name));
      savedViewsToRestore = snapshot.savedViews.map((candidate) => {
        const view = parseSavedView(candidate);
        if (!view || !tagsInSnapshot.has(view.tag)) throw new Error('Invalid saved view in version snapshot.');
        return view;
      });
    }
    // Tokens are device-local. Keep them for connection names that survive this replacement.
    const localTokens = this.localConnectionTokenHashes();
    this.db.exec(
      'DELETE FROM saved_views; DELETE FROM entities; DELETE FROM comments; DELETE FROM blocks; DELETE FROM tags; DELETE FROM connections;',
    );
    this.insertSnapshotBlobs(blobs);
    const snapshotTags = new Map<string, TagSchema>();
    const insertTag = this.db.prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)');
    for (const tag of tags as TagSchema[]) {
      if (!tag || typeof tag.name !== 'string' || !Array.isArray(tag.fields)) {
        throw new Error('Invalid tag in version snapshot');
      }
      snapshotTags.set(tag.name, tag);
      insertTag.run(tag.name, String(tag.icon ?? ''), String(tag.color ?? ''), JSON.stringify(tag.fields));
    }
    const insertPage = this.db.prepare(
      "INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, ?, ?, 'page', ?, NULL)",
    );
    const pageIds = new Set<string>();
    for (const page of pages as SyncSnapshotPage[]) {
      if (!page || typeof page.id !== 'string') throw new Error('Invalid page in version snapshot');
      pageIds.add(page.id);
      insertPage.run(page.id, page.parentId ?? null, Math.floor(Number(page.position) || 0), String(page.title ?? ''));
    }
    const blockList = blocks as SyncSnapshotBlock[];
    const blockById = new Map(blockList.map((block) => [block.id, block]));
    const depthCache = new Map<string, number>();
    const depthOf = (block: SyncSnapshotBlock, seen: Set<string> = new Set()): number => {
      const cached = depthCache.get(block.id);
      if (cached !== undefined) return cached;
      if (seen.has(block.id)) throw new Error('Version snapshot contains a block cycle.');
      seen.add(block.id);
      let depth = 0;
      if (block.parentId !== null && block.parentId !== undefined) {
        if (pageIds.has(block.parentId)) depth = 0;
        else {
          const parent = blockById.get(block.parentId);
          if (!parent) throw new Error('Version snapshot has a block with a missing parent.');
          depth = depthOf(parent, seen) + 1;
        }
      }
      depthCache.set(block.id, depth);
      return depth;
    };
    const sortedBlocks = [...blockList].sort((a, b) => depthOf(a) - depthOf(b) || a.id.localeCompare(b.id));
    const insertBlock = this.db.prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)');
    for (const block of sortedBlocks) {
      if (!block || typeof block.id !== 'string' || typeof block.kind !== 'string') {
        throw new Error('Invalid block in version snapshot');
      }
      insertBlock.run(
        block.id,
        block.parentId ?? null,
        Math.floor(Number(block.position) || 0),
        block.kind,
        String(block.text ?? ''),
        block.tag ?? null,
      );
    }
    this.validateSnapshotAttachmentBlocks(sortedBlocks);
    const insertEntity = this.db.prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)');
    for (const entity of entities) {
      if (!entity || typeof entity.id !== 'string' || typeof entity.tag !== 'string') {
        throw new Error('Invalid entity in version snapshot');
      }
      const fields = withoutComputedFields(snapshotTags.get(entity.tag), entity.fields ?? {});
      insertEntity.run(entity.id, entity.tag, JSON.stringify(fields));
    }
    const insertComment = this.db.prepare(
      'INSERT INTO comments (id, page_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const comment of comments as Comment[]) {
      if (
        !comment ||
        typeof comment.id !== 'string' ||
        typeof comment.pageId !== 'string' ||
        typeof comment.author !== 'string' ||
        typeof comment.body !== 'string' ||
        typeof comment.createdAt !== 'string'
      ) {
        throw new Error('Invalid comment in version snapshot');
      }
      insertComment.run(comment.id, comment.pageId, comment.author, comment.body, comment.createdAt);
    }
    const insertConnection = this.db.prepare(
      'INSERT INTO connections (name, policy, created_at, token_hash) VALUES (?, ?, ?, ?)',
    );
    for (const connection of connections as ConnectionRecord[]) {
      const name = String(connection.name);
      insertConnection.run(name, String(connection.policy), String(connection.createdAt), localTokens.get(name) ?? null);
    }
    for (const savedView of savedViewsToRestore) {
      this.insertSavedViewRecord(savedView, false, !preserveSavedViews);
    }
  }

  exportSyncSnapshot(notebookId: string): SyncSnapshotData {
    const tags = this.listTags();
    const pages: SyncSnapshotPage[] = this.listPages().map((page) => ({
      id: page.id,
      title: page.title,
      position: page.position,
      parentId: page.parentId,
    }));
    const blockRows = this.db
      .prepare("SELECT id, parent_id, position, kind, text, tag FROM blocks WHERE kind <> 'page' ORDER BY id")
      .all() as unknown as BlockRow[];
    const blocks = blockRows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      position: row.position,
      kind: row.kind,
      text: row.text,
      tag: row.tag,
    }));
    const entityRows = this.db.prepare('SELECT id, tag, fields_json FROM entities ORDER BY id').all() as unknown as EntityRow[];
    const tagByEntity = new Map(tags.map((tag) => [tag.name, tag]));
    const entities = entityRows.map((row) => ({
      id: row.id,
      tag: row.tag,
      fields: withoutComputedFields(tagByEntity.get(row.tag), parseJson<Record<string, unknown>>(row.fields_json) ?? {}),
    }));
    const opRows = this.db.prepare('SELECT * FROM op_log ORDER BY id').all() as unknown as OpRow[];
    const opLog = opRows.map((row) => ({
      id: row.id,
      ts: row.ts,
      actorKind: row.actor_kind,
      actorName: row.actor_name,
      action: row.action,
      targetTable: row.target_table,
      targetId: row.target_id,
      field: row.field,
      oldValue: parseJson<unknown>(row.old_value),
      newValue: parseJson<unknown>(row.new_value),
      status: row.status,
      batchId: row.batch_id,
      revertOf: row.revert_of,
      revertedBy: row.reverted_by,
      redoOf: row.redo_of ?? null,
    }));
    const connections = this.listConnections()
      .map(({ name, policy, createdAt }) => ({ name, policy, createdAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const commentRows = this.db
      .prepare('SELECT id, page_id, author, body, created_at FROM comments ORDER BY id')
      .all() as unknown as CommentRow[];
    return {
      format: 'endpaper-sync-snapshot',
      version: 1,
      notebookId,
      tags: tags.map((tag) => ({ name: tag.name, icon: tag.icon, color: tag.color, fields: tag.fields })),
      pages,
      blocks,
      entities,
      opLog,
      connections,
      comments: commentRows.map((row) => this.mapCommentRow(row)),
      savedViews: this.listSavedViews(),
      blobs: this.snapshotBlobRecords(),
      trash: this.exportTrashEntries(),
    };
  }

  importSyncSnapshot(raw: unknown, expectedNotebookId: string): { revision: number } {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid sync snapshot.');
    const snapshot = raw as Partial<SyncSnapshotData>;
    if (snapshot.format !== 'endpaper-sync-snapshot' || snapshot.version !== 1) throw new Error('Unsupported sync snapshot format.');
    if (snapshot.notebookId !== expectedNotebookId) throw new Error('Sync snapshot belongs to a different notebook id.');
    const { tags, pages, blocks, entities, opLog, connections } = snapshot;
    const comments = snapshot.comments ?? [];
    const savedViews = snapshot.savedViews ?? [];
    const blobs = parseSnapshotBlobs(snapshot.blobs);
    const rawTrash = snapshot.trash === undefined ? [] : snapshot.trash;
    if (
      !Array.isArray(tags) ||
      !Array.isArray(pages) ||
      !Array.isArray(blocks) ||
      !Array.isArray(entities) ||
      !Array.isArray(opLog) ||
      !Array.isArray(connections) ||
      !Array.isArray(comments) ||
      !Array.isArray(savedViews) ||
      !Array.isArray(rawTrash)
    ) {
      throw new Error('Sync snapshot is incomplete.');
    }
    const trash: StoredTrashEntry[] = [];
    const trashIds = new Set<string>();
    for (const candidate of rawTrash) {
      const entry = normalizeTrashEntry(candidate, { strict: true });
      if (!entry) throw new Error('Invalid trash entry in sync snapshot.');
      if (trashIds.has(entry.pageId)) {
        throw new Error(`Duplicate trash entry in sync snapshot: ${entry.pageId}`);
      }
      trashIds.add(entry.pageId);
      trash.push(entry);
    }
    trash.sort(compareTrashEntries);
    const result = this.tx(() => {
      // Tokens are local and never read from the incoming snapshot. Keep the
      // existing hash when a connection with the same name survives the import.
      const localTokens = this.localConnectionTokenHashes();
      this.db.exec(
        'DELETE FROM trash_pages; DELETE FROM saved_views; DELETE FROM entities; DELETE FROM blocks; DELETE FROM op_log; DELETE FROM connections; DELETE FROM tags; DELETE FROM comments;',
      );
      const snapshotTags = new Map<string, TagSchema>();
      const insertTag = this.db.prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)');
      for (const tag of tags as TagSchema[]) {
        if (!tag || typeof tag.name !== 'string' || !Array.isArray(tag.fields)) throw new Error('Invalid tag in sync snapshot.');
        snapshotTags.set(tag.name, tag);
        insertTag.run(tag.name, String(tag.icon ?? ''), String(tag.color ?? ''), JSON.stringify(tag.fields));
      }
      const insertBlock = this.db.prepare('INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)');
      const insertPage = this.db.prepare(
        "INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, ?, ?, 'page', ?, NULL)",
      );
      this.insertSnapshotBlobs(blobs);
      const pageIds = new Set<string>();
      for (const page of pages as Array<SyncSnapshotPage & { parentId?: unknown }>) {
        if (!page || typeof page.id !== 'string') throw new Error('Invalid page in sync snapshot.');
        pageIds.add(page.id);
        const parentId = typeof page.parentId === 'string' && page.parentId !== '' ? page.parentId : null;
        insertPage.run(page.id, parentId, Math.floor(Number(page.position) || 0), String(page.title ?? ''));
      }
      const blockList = blocks as SyncSnapshotBlock[];
      const blockById = new Map(blockList.map((block) => [block.id, block]));
      const depthCache = new Map<string, number>();
      const depthOf = (block: SyncSnapshotBlock, seen: Set<string> = new Set()): number => {
        const cached = depthCache.get(block.id);
        if (cached !== undefined) return cached;
        if (seen.has(block.id)) throw new Error('Sync snapshot contains a block cycle.');
        seen.add(block.id);
        let depth = 0;
        if (block.parentId !== null && block.parentId !== undefined) {
          if (pageIds.has(block.parentId)) depth = 0;
          else {
            const parent = blockById.get(block.parentId);
            if (!parent) throw new Error('Sync snapshot has a block with a missing parent.');
            depth = depthOf(parent, seen) + 1;
          }
        }
        depthCache.set(block.id, depth);
        return depth;
      };
      const sortedBlocks = [...blockList].sort((a, b) => depthOf(a) - depthOf(b) || a.id.localeCompare(b.id));
      for (const block of sortedBlocks) {
        if (!block || typeof block.id !== 'string' || typeof block.kind !== 'string') throw new Error('Invalid block in sync snapshot.');
        insertBlock.run(block.id, block.parentId ?? null, Math.floor(Number(block.position) || 0), block.kind, String(block.text ?? ''), block.tag ?? null);
      }
      this.validateSnapshotAttachmentBlocks(sortedBlocks);
      const insertEntity = this.db.prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)');
      for (const entity of entities as Array<{ id: string; tag: string; fields: Record<string, unknown> }>) {
        if (!entity || typeof entity.id !== 'string' || typeof entity.tag !== 'string') throw new Error('Invalid entity in sync snapshot.');
        const fields = withoutComputedFields(snapshotTags.get(entity.tag), entity.fields ?? {});
        insertEntity.run(entity.id, entity.tag, JSON.stringify(fields));
      }
      const insertOp = this.db.prepare(
        'INSERT INTO op_log (id, ts, actor_kind, actor_name, action, target_table, target_id, field, old_value, new_value, status, batch_id, revert_of, reverted_by, redo_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const op of opLog as Array<Record<string, any>>) {
        insertOp.run(
          Number(op.id),
          String(op.ts),
          String(op.actorKind),
          String(op.actorName),
          String(op.action),
          String(op.targetTable),
          String(op.targetId),
          op.field ?? null,
          rowJson(op.oldValue),
          rowJson(op.newValue),
          String(op.status),
          op.batchId ?? null,
          op.revertOf === null || op.revertOf === undefined ? null : Number(op.revertOf),
          op.revertedBy === null || op.revertedBy === undefined ? null : Number(op.revertedBy),
          op.redoOf === null || op.redoOf === undefined ? null : Number(op.redoOf),
        );
      }
      const insertConnection = this.db.prepare(
        'INSERT INTO connections (name, policy, created_at, token_hash) VALUES (?, ?, ?, ?)',
      );
      for (const connection of connections as ConnectionRecord[]) {
        const name = String(connection.name);
        insertConnection.run(name, String(connection.policy), String(connection.createdAt), localTokens.get(name) ?? null);
      }
      const insertComment = this.db.prepare(
        'INSERT INTO comments (id, page_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
      );
      for (const comment of comments as Comment[]) {
        if (
          !comment ||
          typeof comment.id !== 'string' ||
          typeof comment.pageId !== 'string' ||
          typeof comment.author !== 'string' ||
          typeof comment.body !== 'string' ||
          typeof comment.createdAt !== 'string'
        ) {
          throw new Error('Invalid comment in sync snapshot.');
        }
        insertComment.run(comment.id, comment.pageId, comment.author, comment.body, comment.createdAt);
      }
      for (const candidate of savedViews) {
        const view = parseSavedView(candidate);
        if (!view || !snapshotTags.has(view.tag)) throw new Error('Invalid saved view in sync snapshot.');
        this.insertSavedViewRecord(view);
      }
      for (const entry of trash) {
        // An active page and a deleted snapshot for the same id cannot both
        // describe one notebook. Existing page rows win, matching a stale
        // restore collision.
        if ((pages as Array<{ id?: unknown }>).some((page) => page?.id === entry.pageId)) continue;
        this.validateSnapshotAttachmentBlocks(entry.snapshot.blocks);
        this.writeTrashEntry(entry);
      }
      return { revision: this.getRevision() };
    });
    // Replacing rows on this connection moves no revision when the imported
    // op_log has the same newest id, so make cached reads miss explicitly.
    this.contentEpoch += 1;
    return result;
  }

  getSyncConfig(): SyncConfigView {
    return getSyncConfigView(this);
  }

  configureSync(input: SyncConfigInput): SyncConfigView {
    return configureSync(this, input);
  }

  disableSync(): SyncConfigView {
    return disableSync(this);
  }

  setSyncAutoSync(enabled: boolean): SyncConfigView {
    return setSyncAutoSync(this, Boolean(enabled));
  }

  syncNow(options: SyncNowOptions = {}): Promise<SyncResult> {
    return syncNow(this, options);
  }

  pruneRemoteRevisions(keep: number): Promise<PruneRevisionsResult> {
    return pruneRemoteRevisions(this, keep);
  }

  getState(): NotebookState {
    // Capture both stamp parts before reading data. If another connection
    // commits while rows are being read, the stored stamp is older than the
    // new data and the next poll loads the state again instead of missing it.
    const dataVersion = this.getDataVersion();
    const revision = this.getRevision();
    return {
      path: this.filePath,
      revision,
      dataVersion,
      pages: this.listPages(),
      tags: this.listTags(),
      entities: this.listEntities({ limit: 2000 }),
      connections: this.listConnections(),
      ops: this.listOps(100),
      comments: this.listComments(),
      savedViews: this.listSavedViews(),
      trash: this.listTrash(),
    };
  }

  /* ------------------------------------------------------------------ */
  /* import                                                              */
  /* ------------------------------------------------------------------ */

  private importRelationCandidates(targetTag: string | undefined): Array<{ id: string; name: string }> {
    if (!targetTag) return [];
    return this.db
      .prepare('SELECT e.id AS id, b.text AS name FROM entities e JOIN blocks b ON b.id = e.id WHERE e.tag = ?')
      .all(targetTag) as unknown as Array<{ id: string; name: string }>;
  }

  private resolveImportRelation(
    def: FieldDef,
    raw: string,
    candidates: Array<{ id: string; name: string }>,
  ): { id: string | null; reason?: string } {
    const value = raw.trim();
    if (value === '') return { id: null };
    if (candidates.some((candidate) => candidate.id === value)) return { id: value };
    const lower = value.toLowerCase();
    const byName = candidates.filter((candidate) => candidate.name.trim().toLowerCase() === lower);
    if (byName.length === 1) return { id: byName[0].id };
    if (byName.length > 1) {
      return {
        id: null,
        reason: `matches ${byName.length} #${def.targetTag} entities by the name "${value}"`,
      };
    }
    return { id: null, reason: `could not resolve "${value}" to a #${def.targetTag} entity` };
  }

  importCsv(input: CsvImportInput): ImportResult {
    const csvText = typeof input?.csv === 'string' ? input.csv : '';
    const tagName = normalizeTagName(typeof input?.tag === 'string' ? input.tag : '');
    const requestedTitle = typeof input?.pageTitle === 'string' ? input.pageTitle.trim() : '';
    if (requestedTitle.length > 200) throw new Error('Page title is too long (max 200 characters)');

    const warnings: string[] = [];
    const skipped: ImportSkip[] = [];
    const addWarning = (message: string) => {
      if (!warnings.includes(message)) warnings.push(message);
    };
    const records = parseCsvRecords(csvText);
    if (records.length === 0) {
      return {
        kind: 'csv',
        pageIds: [],
        imported: 0,
        skipped: [{ row: 1, message: 'No header row found.' }],
        warnings,
      };
    }

    const headers = records[0].cells.map((cell) => cell.trim());
    let nameColumn = headers.findIndex((header) => /^(name|title)$/i.test(header));
    if (nameColumn < 0) {
      nameColumn = 0;
      addWarning('No Name or Title column was found; the first column was used as the entity name.');
    }

    const existingSchema = this.getTag(tagName);
    const columns: Array<{ index: number; header: string; def: FieldDef }> = [];
    let schema: TagSchema;
    if (existingSchema) {
      schema = existingSchema;
      for (let index = 0; index < headers.length; index += 1) {
        if (index === nameColumn) continue;
        const header = headers[index];
        if (!header) continue;
        const def = findImportField(schema, header);
        if (!def) {
          addWarning(`Column "${header}" does not match a field in #${tagName} and was ignored.`);
          continue;
        }
        if (isComputedField(def)) {
          addWarning(`Column "${header}" maps to computed field "${def.key}" and was ignored.`);
          continue;
        }
        if (columns.some((column) => column.def.key === def.key)) {
          addWarning(`Column "${header}" maps to field "${def.key}", which was already mapped; the duplicate column was ignored.`);
          continue;
        }
        columns.push({ index, header, def });
      }
    } else {
      const taken = new Set<string>();
      for (let index = 0; index < headers.length; index += 1) {
        if (index === nameColumn) continue;
        const header = headers[index];
        if (!header) continue;
        if (columns.length >= 40) {
          addWarning(`Column "${header}" was ignored: an imported tag can have at most 40 fields.`);
          continue;
        }
        const label = importFieldLabel(header);
        const def: FieldDef = { key: importFieldKey(label, taken), label, type: 'text', default: '' };
        columns.push({ index, header, def });
      }
      schema = { ...emptyTagSchema(tagName), fields: columns.map((column) => column.def) };
      addWarning(
        `Tag #${tagName} did not exist; it was created with ${schema.fields.length} text fields. Typed preservation needs an existing tag schema.`,
      );
    }

    const allDataRecords = records.slice(1);
    let dataRecords = allDataRecords;
    if (allDataRecords.length > MAX_IMPORT_ROWS) {
      const firstSkipped = allDataRecords[MAX_IMPORT_ROWS];
      skipped.push({
        row: firstSkipped.row,
        message: `CSV import handles at most ${MAX_IMPORT_ROWS} data rows; this row and later rows were not imported.`,
      });
      addWarning(`CSV import stopped after ${MAX_IMPORT_ROWS} data rows.`);
      dataRecords = allDataRecords.slice(0, MAX_IMPORT_ROWS);
    }

    const relationCache = new Map<string, Array<{ id: string; name: string }>>();
    const candidatesFor = (targetTag: string | undefined) => {
      const key = targetTag ?? '';
      let list = relationCache.get(key);
      if (!list) {
        list = this.importRelationCandidates(targetTag);
        relationCache.set(key, list);
      }
      return list;
    };

    const validRows: Array<{ row: number; name: string; patch: Record<string, unknown> }> = [];
    for (const record of dataRecords) {
      const name = (record.cells[nameColumn] ?? '').trim();
      if (!name) {
        skipped.push({ row: record.row, message: 'Missing name or title.' });
        continue;
      }
      if (record.cells.length > headers.length) {
        addWarning(
          `Row ${record.row}: ${record.cells.length - headers.length} extra cell(s) beyond the header were ignored.`,
        );
      }
      const rowWarnings: string[] = [];
      const patch: Record<string, unknown> = {};
      const errors: string[] = [];
      for (const column of columns) {
        const { def } = column;
        const raw = record.cells[column.index] ?? '';
        if (def.type === 'relation') {
          const value = raw.trim();
          if (value === '') continue;
          const resolved = this.resolveImportRelation(def, value, candidatesFor(def.targetTag));
          if (resolved.id) {
            patch[def.key] = resolved.id;
          } else {
            rowWarnings.push(
              `Row ${record.row}: Field "${def.label}" ${resolved.reason}; the cell was left blank.`,
            );
          }
          continue;
        }
        const parsed = parseImportCell(def, raw);
        if (parsed.status === 'blank') continue;
        if (parsed.status === 'ignore') continue;
        if (parsed.status === 'invalid') {
          errors.push(parsed.message);
          continue;
        }
        patch[def.key] = parsed.value;
      }
      if (errors.length > 0) {
        skipped.push({ row: record.row, message: errors.join('; ') });
        continue;
      }
      for (const warning of rowWarnings) addWarning(warning);
      validRows.push({ row: record.row, name, patch });
    }

    if (validRows.length === 0) {
      return { kind: 'csv', pageIds: [], imported: 0, skipped, warnings };
    }

    if (!existingSchema) {
      this.ensureTag(tagName);
      if (schema.fields.length > 0) this.updateTagSchema(tagName, schema.fields);
    }

    const page = this.createPage(requestedTitle || `Imported ${tagName}`);
    const blocks: BlockInput[] = validRows.map((row) => ({
      id: randomUUID(),
      kind: 'bullet' as const,
      text: row.name,
      tag: tagName,
      depth: 0,
    }));
    this.savePage(page.id, blocks);
    for (let index = 0; index < blocks.length; index += 1) {
      const fields = validRows[index].patch;
      if (Object.keys(fields).length > 0) this.updateEntityFields(blocks[index].id, fields);
    }
    return { kind: 'csv', pageIds: [page.id], imported: validRows.length, skipped, warnings };
  }

  importMarkdown(markdown: string): ImportResult {
    const text = typeof markdown === 'string' ? markdown : '';
    const tags = this.listTags();
    const existing = new Map(tags.map((tag) => [tag.name, tag]));
    const parsed = parseMarkdownImport(text, tags);
    const warnings = [...parsed.warnings];
    const skipped = [...parsed.skipped];
    const addWarning = (message: string) => {
      if (!warnings.includes(message)) warnings.push(message);
    };

    if (parsed.pages.length === 0) {
      if (skipped.length === 0) skipped.push({ row: 1, message: 'Markdown is empty.' });
      return { kind: 'markdown', pageIds: [], imported: 0, skipped, warnings };
    }
    for (const page of parsed.pages) {
      if (page.title.length > 200) throw new Error('Page title is too long (max 200 characters)');
    }

    // Unknown tags become text fields built from every field label they use.
    const unknownLabels = new Map<string, Map<string, string>>();
    for (const page of parsed.pages) {
      for (const block of page.blocks) {
        if (!block.tag || existing.has(block.tag)) continue;
        let labels = unknownLabels.get(block.tag);
        if (!labels) {
          labels = new Map();
          unknownLabels.set(block.tag, labels);
        }
        for (const pair of block.pairs) {
          const label = importFieldLabel(pair.label);
          const norm = label.toLowerCase();
          if (!labels.has(norm)) labels.set(norm, label);
        }
      }
    }
    const createdSchemas = new Map<string, TagSchema>();
    for (const [tagName, labels] of unknownLabels) {
      const taken = new Set<string>();
      const fields: FieldDef[] = [];
      for (const label of labels.values()) {
        if (fields.length >= 40) {
          addWarning(`Tag #${tagName} has more than 40 imported fields; extra fields were ignored.`);
          break;
        }
        fields.push({ key: importFieldKey(label, taken), label, type: 'text', default: '' });
      }
      createdSchemas.set(tagName, { ...emptyTagSchema(tagName), fields });
      addWarning(
        `Tag #${tagName} did not exist; it was created with ${fields.length} text fields. Typed preservation needs an existing tag schema.`,
      );
    }
    for (const [tagName, schema] of createdSchemas) {
      if (this.getTag(tagName)) continue;
      this.ensureTag(tagName);
      if (schema.fields.length > 0) this.updateTagSchema(tagName, schema.fields);
    }
    const allSchemas = new Map(this.listTags().map((tag) => [tag.name, tag]));

    const relationCache = new Map<string, Array<{ id: string; name: string }>>();
    const candidatesFor = (targetTag: string | undefined) => {
      const key = targetTag ?? '';
      let list = relationCache.get(key);
      if (!list) {
        list = this.importRelationCandidates(targetTag);
        relationCache.set(key, list);
      }
      return list;
    };

    const buildPatch = (schema: TagSchema, block: MarkdownImportBlock): Record<string, unknown> => {
      const patch: Record<string, unknown> = {};
      const seen = new Set<string>();
      for (const pair of block.pairs) {
        const def = findImportField(schema, pair.label);
        if (!def) {
          addWarning(`Line ${block.line}: Field "${pair.label}" does not exist on #${schema.name} and was ignored.`);
          continue;
        }
        if (seen.has(def.key)) {
          addWarning(`Line ${block.line}: Field "${def.label}" appeared more than once; the later value was ignored.`);
          continue;
        }
        seen.add(def.key);
        if (isComputedField(def)) {
          addWarning(`Line ${block.line}: Field "${def.label}" is computed and read-only and was ignored.`);
          continue;
        }
        if (def.type === 'relation') {
          const value = pair.value.trim();
          if (value === '') continue;
          const resolved = this.resolveImportRelation(def, value, candidatesFor(def.targetTag));
          if (resolved.id) {
            patch[def.key] = resolved.id;
          } else {
            addWarning(
              `Line ${block.line}: Field "${def.label}" ${resolved.reason}; the value was ignored.`,
            );
          }
          continue;
        }
        const parsedValue = parseImportCell(def, pair.value);
        if (parsedValue.status === 'blank') continue;
        if (parsedValue.status === 'invalid') {
          addWarning(`Line ${block.line}: ${parsedValue.message}; the default was kept.`);
          continue;
        }
        if (parsedValue.status === 'value') patch[def.key] = parsedValue.value;
      }
      if (block.kind === 'task' && block.checked && !('status' in patch)) {
        const status = schema.fields.find(
          (def) => def.key === 'status' && def.type === 'choice' && (def.options ?? []).includes('Done'),
        );
        if (status) patch.status = 'Done';
      }
      return patch;
    };

    const pageIds: string[] = [];
    let imported = 0;
    for (const pageDraft of parsed.pages) {
      const page = this.createPage(pageDraft.title);
      pageIds.push(page.id);
      const blocks: BlockInput[] = [];
      const patches: Array<Record<string, unknown>> = [];
      for (const block of pageDraft.blocks) {
        blocks.push({
          id: randomUUID(),
          kind: block.kind,
          text: block.text,
          tag: block.tag,
          depth: block.depth,
        });
        let patch: Record<string, unknown> = {};
        if (block.tag) {
          const schema = allSchemas.get(block.tag);
          if (schema) patch = buildPatch(schema, block);
          else addWarning(`Line ${block.line}: Unknown tag #${block.tag} was ignored.`);
        }
        patches.push(patch);
      }
      if (blocks.length > 0) this.savePage(page.id, blocks);
      for (let index = 0; index < blocks.length; index += 1) {
        if (Object.keys(patches[index]).length > 0) {
          this.updateEntityFields(blocks[index].id, patches[index]);
        }
        imported += 1;
      }
    }
    return { kind: 'markdown', pageIds, imported, skipped, warnings };
  }

  private exportSnapshot(): ExportSnapshot {
    const pages = this.listPages();
    const blocksByPage: Record<string, EditorBlock[]> = {};
    for (const page of pages) blocksByPage[page.id] = this.getPage(page.id).blocks;
    return {
      exportedAt: new Date().toISOString(),
      tags: this.listTags(),
      pages,
      blocksByPage,
      entities: this.listEntities({ limit: 100000 }),
      comments: this.listComments(),
      savedViews: this.listSavedViews(),
      blobs: this.snapshotBlobRecords(),
      trash: this.exportTrashEntries(),
    };
  }

  exportMarkdown(): string {
    return exportMarkdown(this.exportSnapshot());
  }

  exportJSON(): string {
    const snapshot = this.exportSnapshot();
    return exportJson({
      ...snapshot,
      opLog: this.listOps(5000),
      connections: this.listConnections().map(({ name, policy, createdAt }) => ({ name, policy, createdAt })),
    });
  }

  exportToFiles(dir?: string): ExportResult {
    const outDir = dir ?? (this.filePath === ':memory:' ? path.join(process.cwd(), 'Exports') : path.join(path.dirname(this.filePath), 'Exports'));
    mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const markdownPath = path.join(outDir, `Endpaper-${stamp}.md`);
    const jsonPath = path.join(outDir, `Endpaper-${stamp}.json`);
    writeFileSync(markdownPath, this.exportMarkdown(), 'utf8');
    writeFileSync(jsonPath, this.exportJSON(), 'utf8');
    return { markdownPath, jsonPath };
  }
}

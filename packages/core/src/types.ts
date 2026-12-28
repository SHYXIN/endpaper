export type FieldType =
  | 'text'
  | 'number'
  | 'choice'
  | 'rating'
  | 'checkbox'
  | 'date'
  | 'relation'
  | 'formula'
  | 'rollup';

export type RollupAggregate = 'sum' | 'avg' | 'min' | 'max' | 'count';

export interface RollupDef {
  relationKey: string;
  fieldKey: string;
  aggregate: RollupAggregate;
}

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  options?: string[];
  default?: string | number | boolean;
  /** Normalized name of the tag whose entities a relation field may point to. */
  targetTag?: string;
  /** Safe arithmetic expression for a formula field. */
  formula?: string;
  /** Source relation and target field for a rollup field. */
  rollup?: RollupDef;
}

export interface TagSchema {
  name: string;
  icon: string;
  color: string;
  fields: FieldDef[];
}

export interface TagMeta {
  icon: string;
  color: string;
}

export interface PageInfo {
  id: string;
  title: string;
  position: number;
  parentId: string | null;
}

export interface PageSnapshotBlock {
  id?: string;
  parentId: string | null;
  position: number;
  kind: string;
  text: string;
  tag: string | null;
  fields?: Record<string, unknown>;
}

export interface PageSnapshot {
  parentId: string | null;
  page: PageSnapshotBlock;
  blocks: Array<PageSnapshotBlock & { id: string }>;
}

/** One content block under a page, in document-tree order. Never a page row. */
export interface PageContentBlock {
  id: string;
  parentId: string | null;
  position: number;
  kind: string;
  text: string;
  tag: string | null;
}

export interface TrashEntry {
  pageId: string;
  title: string;
  deletedAt: string;
}

export interface StoredTrashEntry extends TrashEntry {
  snapshot: PageSnapshot;
}

export interface SearchHit {
  kind: 'page' | 'entity' | 'block';
  id: string;
  pageId: string;
  pageTitle: string;
  tag?: string;
  text: string;
  snippet: string;
}

/** A page-level comment. Comments are plain text and sync inside the encrypted snapshot. */
export interface Comment {
  id: string;
  pageId: string;
  author: string;
  body: string;
  createdAt: string;
}

export type SavedViewKind = 'table' | 'board';
export type SavedViewDirection = 'asc' | 'desc';

/** A named table or board view. Tags, fields, and connection identity never live in this record. */
export interface SavedViewInput {
  tag: string;
  name: string;
  kind: SavedViewKind;
  filter: string;
  sortField: string;
  sortDirection: SavedViewDirection;
  columns: string[];
}

export interface SavedView extends SavedViewInput {
  id: string;
  createdAt: string;
}

export interface SavedViewImportResult {
  imported: SavedView[];
  skipped: number;
}

export interface InlineQuerySpec {
  version: 1;
  tag: string;
  filter: string;
  sort: string;
  direction: 'asc' | 'desc';
  limit: number;
}

/** Legacy inline attachment stored as base64 JSON in block text. */
export interface AttachmentSpecV1 {
  version: 1;
  fileName: string;
  mimeType: string;
  data: string;
}

/** Content-addressed reference to the SQLite attachment blob store. */
export interface AttachmentSpecV2 {
  version: 2;
  fileName: string;
  mimeType: string;
  blobId: string;
  size: number;
}

export type AttachmentSpec = AttachmentSpecV1 | AttachmentSpecV2;

/** Metadata for one stored blob. `id` is the SHA-256 hex of the bytes. */
export interface AttachmentBlobInfo {
  id: string;
  size: number;
  chunkCount: number;
  createdAt: string;
}

/** One blob in sync and version snapshots; chunks are base64 in sequence order. */
export interface SyncSnapshotBlob {
  id: string;
  size: number;
  createdAt: string;
  chunks: string[];
}

/** Result of migrating legacy inline attachments into blob references. */
export interface MigrateAttachmentsResult {
  migrated: number;
  skipped: number;
  opIds: number[];
}

export type BlockKind =
  | 'page'
  | 'paragraph'
  | 'heading'
  | 'bullet'
  | 'task'
  | 'query'
  | 'attachment'
  | 'code'
  | 'quote'
  | 'divider';
export type ContentBlockKind = Exclude<BlockKind, 'page'>;

export interface TextLink {
  label: string;
  url: string;
}

export type TextLinkPart =
  | { type: 'text'; text: string }
  | ({ type: 'link' } & TextLink);

export interface EditorBlock {
  id: string;
  kind: ContentBlockKind;
  text: string;
  tag: string | null;
  depth: number;
  position: number;
}

export interface BlockInput {
  id: string;
  kind: ContentBlockKind;
  text: string;
  tag: string | null;
  depth: number;
}

export interface EntityRecord {
  id: string;
  tag: string;
  name: string;
  fields: Record<string, unknown>;
  blockId: string;
  pageId: string | null;
  position: number;
}

export type ConnectionPolicy = 'approval' | 'direct';

export interface ConnectionRecord {
  name: string;
  policy: ConnectionPolicy;
  createdAt: string;
  /** True when this device holds a token hash for the connection. Never travels in sync snapshots. */
  hasToken?: boolean;
}

/** Plaintext token is returned once by setConnectionToken. Only its hash is stored. */
export interface ConnectionTokenResult {
  token: string;
  connection: ConnectionRecord;
}

export type ActorKind = 'human' | 'agent';

export interface Actor {
  kind: ActorKind;
  name: string;
}

export type OpAction =
  | 'update_field'
  | 'create_entity'
  | 'create_block'
  | 'update_block'
  | 'delete_block'
  | 'move_block'
  | 'create_page'
  | 'rename_page'
  | 'delete_page'
  | 'restore_trash_page'
  | 'purge_trash_page'
  | 'move_page'
  | 'update_tag_schema'
  | 'rename_tag'
  | 'delete_tag'
  | 'update_tag_meta'
  | 'bulk_update_field'
  | 'bulk_set_tag'
  | 'bulk_delete_entities'
  | 'add_comment'
  | 'restore_version'
  | 'create_saved_view'
  | 'delete_saved_view';

/** Old and new values of one bulk field op, keyed by entity id. */
export interface BulkUpdateFieldValue {
  tag: string;
  fieldKey: string;
  /** Only the entities whose value changed. */
  entityIds: string[];
  values: Record<string, unknown>;
}

/** One entity's tag and stored source fields on one side of a bulk retag. */
export interface BulkSetTagChange {
  id: string;
  tag: string | null;
  fields: Record<string, unknown> | null;
}

export interface BulkSetTagValue {
  /** The tag the bulk action targets. Null means No tag. */
  newTag: string | null;
  changes: BulkSetTagChange[];
}

export interface BulkDeleteBlockSnapshot {
  id: string;
  parentId: string | null;
  position: number;
  kind: string;
  text: string;
  tag: string | null;
  fields?: Record<string, unknown>;
}

/** Full deleted subtrees, in parent-before-child order. */
export interface BulkDeleteEntitiesValue {
  /** Selected ids that are not descendants of another selected id. */
  roots: string[];
  blocks: BulkDeleteBlockSnapshot[];
  entities: Array<{ id: string; tag: string; fields: Record<string, unknown> }>;
}

export interface BulkWriteResult {
  /** Updated entities, retagged entities, or deleted blocks, depending on the call. */
  changed: number;
  opIds: number[];
}

export type OpStatus = 'applied' | 'pending' | 'rejected' | 'reverted';

export interface OpRecord {
  id: number;
  ts: string;
  actorKind: ActorKind;
  actorName: string;
  action: OpAction;
  targetTable: string;
  targetId: string;
  field: string | null;
  oldValue: unknown;
  newValue: unknown;
  status: OpStatus;
  batchId: string | null;
  revertOf: number | null;
  revertedBy: number | null;
  /** For a redo row, the applied undo row it reapplies. Null for every other op. */
  redoOf: number | null;
  summary: string;
}

export interface NotebookState {
  path: string;
  revision: number;
  /** SQLite PRAGMA data_version for this connection. Changes when another connection commits. */
  dataVersion: number;
  pages: PageInfo[];
  tags: TagSchema[];
  entities: EntityRecord[];
  connections: ConnectionRecord[];
  ops: OpRecord[];
  comments: Comment[];
  savedViews: SavedView[];
  /** Deleted-page metadata. Full snapshots stay in the notebook's trash_pages table. */
  trash: TrashEntry[];
}

/**
 * Cheap change stamp for polling. `dataVersion` catches writes by other
 * connections, including raw SQL that appends no op_log row; `revision` is
 * the newest op_log id. A connection's own writes move `revision` only.
 */
export interface NotebookChangeStamp {
  revision: number;
  dataVersion: number;
}

export interface WriteResult {
  status: 'applied' | 'pending';
  opIds: number[];
  entity: EntityRecord | null;
}

/** Result of an agent-attributed tag schema write. Pending writes leave the current schema in place. */
export interface AgentTagSchemaWriteResult {
  status: 'applied' | 'pending';
  opIds: number[];
  /** The schema currently stored after this call. */
  schema: TagSchema;
  /** The proposed schema while an approval write is pending. */
  pendingSchema?: TagSchema;
}

export interface ExportResult {
  markdownPath: string;
  jsonPath: string;
}

export interface ImportSkip {
  /** 1-based CSV record number (header is 1) or 1-based Markdown line number. */
  row: number;
  message: string;
}

export interface ImportResult {
  kind: 'csv' | 'markdown';
  /** New page ids in creation order. Empty when no valid data was imported. */
  pageIds: string[];
  /** CSV: imported entity rows. Markdown: imported blocks. */
  imported: number;
  skipped: ImportSkip[];
  warnings: string[];
}

export interface CsvImportInput {
  tag: string;
  csv: string;
  pageTitle?: string;
}

export interface SyncSnapshotBlock {
  id: string;
  parentId: string | null;
  position: number;
  kind: string;
  text: string;
  tag: string | null;
}

export interface SyncSnapshotOp {
  id: number;
  ts: string;
  actorKind: string;
  actorName: string;
  action: string;
  targetTable: string;
  targetId: string;
  field: string | null;
  oldValue: unknown;
  newValue: unknown;
  status: string;
  batchId: string | null;
  revertOf: number | null;
  revertedBy: number | null;
  /** Optional so snapshots made before redo existed still import. */
  redoOf?: number | null;
}

export interface SyncSnapshotPage {
  id: string;
  title: string;
  position: number;
  parentId: string | null;
}

export interface SyncSnapshotData {
  format: 'endpaper-sync-snapshot';
  version: 1;
  notebookId: string;
  tags: TagSchema[];
  pages: SyncSnapshotPage[];
  blocks: SyncSnapshotBlock[];
  entities: Array<{ id: string; tag: string; fields: Record<string, unknown> }>;
  opLog: SyncSnapshotOp[];
  connections: ConnectionRecord[];
  /** Page-level comments. Older snapshots without this field import as []. */
  comments: Comment[];
  /** Saved Table and Board views. Older snapshots without this field import as []. */
  savedViews?: SavedView[];
  /** Attachment blob store. Older snapshots without this field carry inline v1 attachments only. */
  blobs?: SyncSnapshotBlob[];
  /** Deleted-page snapshots. Older snapshots without this field import as []. */
  trash?: StoredTrashEntry[];
}

export interface SyncConfigInput {
  serverUrl: string;
  notebookId: string;
  passphrase: string;
  token?: string;
}

export interface SyncConfigView {
  configured: boolean;
  serverUrl?: string;
  notebookId?: string;
  deviceId?: string;
  hasToken?: boolean;
  autoSync?: boolean;
  baseRemoteRevision?: number;
  lastSyncedAt?: string | null;
}

/**
 * Version snapshots are local-only. They hold the same notebook content that
 * sync snapshots carry, but never sync_state, op history, or sync secrets.
 */
export type VersionKind = 'named' | 'restore-point';

export interface VersionRestoreOf {
  id: string;
  name: string;
}

/** Metadata returned by Notebook.listVersions, newest first. */
export interface VersionInfo {
  id: string;
  name: string;
  kind: VersionKind;
  createdAt: string;
  /** Set only on a restore point: the version whose restore created it. */
  restoreOf?: VersionRestoreOf;
}

/** Complete notebook content stored with one version (op_log and sync_state stay out). */
export interface VersionContentSnapshot {
  tags: TagSchema[];
  pages: SyncSnapshotPage[];
  blocks: SyncSnapshotBlock[];
  entities: Array<{ id: string; tag: string; fields: Record<string, unknown> }>;
  comments: Comment[];
  connections: ConnectionRecord[];
  /**
   * Saved views at the time of the version. Older version records omit this
   * field; restoring one preserves the views that are currently stored.
   */
  savedViews?: SavedView[];
  /**
   * Attachment blob records needed by this version. Older versions carry only
   * inline v1 attachments and omit this field.
   */
  blobs?: SyncSnapshotBlob[];
}

/** Stored locally in sync_state key `versions`. */
export interface VersionRecord extends VersionInfo {
  snapshot: VersionContentSnapshot;
}

/** oldValue/newValue payload of one restore_version op. */
export interface RestoreVersionValue {
  versionId: string;
  versionName: string;
  snapshot: VersionContentSnapshot;
}

export interface RestoreVersionResult {
  version: VersionInfo;
  restorePoint: VersionInfo;
  op: OpRecord;
}

export type SyncAction = 'pushed' | 'pulled' | 'up_to_date' | 'conflict';

export type MergeConflictKind = 'same-field' | 'delete-vs-edit' | 'older-op-log' | 'other';
export type MergeConflictChoice = 'local' | 'remote';

/** One unresolved conflict reported by the three-way snapshot merge. */
export interface MergeConflictDetail {
  /** Stable identifier used to attach a resolution choice. */
  id: string;
  kind: MergeConflictKind;
  summary: string;
  label?: string;
  field?: string;
  localValue?: unknown;
  remoteValue?: unknown;
  localExists?: boolean;
  remoteExists?: boolean;
  choices: MergeConflictChoice[];
}

export interface SyncConflict {
  localRevision: number;
  remoteRevision: number;
  summary: string;
  details: MergeConflictDetail[];
}

export interface SyncResult {
  action: SyncAction;
  remoteRevision: number;
  localRevision: number;
  message: string;
  conflict?: SyncConflict;
  merged?: boolean;
}

/** Server-side pruning response. `keep` counts the newest retained revisions. */
export interface PruneRevisionsResult {
  ok: true;
  kept: number;
  pruned: number;
  latestRevision: number;
  oldestKeptRevision: number;
  prunedRevisions: number[];
}

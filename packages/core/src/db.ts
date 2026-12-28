import { DatabaseSync } from 'node:sqlite';
import { canonicalTrashSnapshot, normalizeTrashEntry, sortTrashEntries } from './trash.js';

export const README_ROWS: Array<[string, string]> = [
  ['readme', 'This table. One row per table in the notebook file, with plain-English notes for tools and agents.'],
  ['tags', 'Tag definitions. schema_json is a JSON array of typed fields for the tag.'],
  ['blocks', 'Every editable block and page. kind = page rows are pages with parent_id NULL; page_parent_id nests pages among other pages. All other rows form a tree through parent_id, and position orders siblings.'],
  ['entities', 'One row per tagged block. id equals the owning block id. fields_json stores the typed field values.'],
  ['op_log', 'Append-only change log for humans and agents. status = applied | pending | rejected | reverted. Undo writes a new op that points back through revert_of; redo writes a new op that points to its undo row through redo_of. restore_version ops store the content before and after a restore.'],
  ['connections', 'Agent connections allowed to use the MCP server. policy = approval (writes wait for review) or direct (writes apply immediately). token_hash is a local-only SHA-256 hash of the connection token and is never synced or exported.'],
  ['sync_state', 'Local-only sync settings (server URL, notebook id, token, derived key, base remote revision, last snapshot hash) and local-only named versions and restore points under versions. Never included in sync snapshots.'],
  ['trash_pages', 'Deleted pages kept for Trash. page_id is the deleted page id; title and deleted_at are metadata; snapshot_json is the canonical PageSnapshot (parentId, page, blocks) used to restore the full page. Entries sync inside encrypted snapshots and travel in JSON export.'],
  ['comments', 'Page-level comments. id is a random UUID; page_id names the owning page; body is plain text; created_at is ISO time. Comments sync inside the encrypted snapshot.'],
  ['saved_views', 'Saved Table and Board views. id is a UUID; tag names an existing tag; name is 1-60 characters; kind is table or board; filter, sort_field, sort_direction and columns_json describe the view; created_at is ISO time. Views sync inside encrypted snapshots and travel in JSON export.'],
  ['attachment_blobs', 'Content-addressed attachment blobs. id is the lowercase SHA-256 hex of the bytes; size is the byte length; chunk_count is the number of attachment_blob_chunks rows; created_at is ISO time. Blobs sync inside encrypted snapshots and travel in JSON export.'],
  ['attachment_blob_chunks', 'Streamed attachment bytes split into 1 MiB chunks. blob_id references attachment_blobs(id) with ON DELETE CASCADE; seq orders chunks from 0. Rows keep large files out of block text.'],
];

export function openDatabase(filePath: string): DatabaseSync {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  if (filePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS readme (
      table_name TEXT PRIMARY KEY,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tags (
      name TEXT PRIMARY KEY,
      icon TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '',
      schema_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS blocks (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES blocks(id) ON DELETE CASCADE,
      page_parent_id TEXT,
      position INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      tag TEXT REFERENCES tags(name)
    );
    CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_id, position);

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY REFERENCES blocks(id) ON DELETE CASCADE,
      tag TEXT NOT NULL REFERENCES tags(name),
      fields_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_entities_tag ON entities(tag);

    CREATE TABLE IF NOT EXISTS op_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      target_table TEXT NOT NULL,
      target_id TEXT NOT NULL,
      field TEXT,
      old_value TEXT,
      new_value TEXT,
      status TEXT NOT NULL,
      batch_id TEXT,
      revert_of INTEGER,
      reverted_by INTEGER,
      redo_of INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_op_log_status ON op_log(status);

    CREATE TABLE IF NOT EXISTS connections (
      name TEXT PRIMARY KEY,
      policy TEXT NOT NULL DEFAULT 'approval',
      created_at TEXT NOT NULL,
      token_hash TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_comments_page ON comments(page_id, created_at, id);

    CREATE TABLE IF NOT EXISTS saved_views (
      id TEXT PRIMARY KEY,
      tag TEXT NOT NULL CHECK (length(trim(tag)) > 0),
      name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
      kind TEXT NOT NULL CHECK (kind IN ('table', 'board')),
      filter TEXT NOT NULL DEFAULT '',
      sort_field TEXT NOT NULL CHECK (length(trim(sort_field)) > 0),
      sort_direction TEXT NOT NULL CHECK (sort_direction IN ('asc', 'desc')),
      columns_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_saved_views_tag ON saved_views(tag, kind, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_saved_views_created ON saved_views(created_at, id);

    CREATE TABLE IF NOT EXISTS attachment_blobs (
      id TEXT PRIMARY KEY CHECK (length(id) = 64),
      size INTEGER NOT NULL CHECK (size >= 0),
      chunk_count INTEGER NOT NULL CHECK (chunk_count >= 0),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS attachment_blob_chunks (
      blob_id TEXT NOT NULL REFERENCES attachment_blobs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq >= 0),
      data BLOB NOT NULL,
      PRIMARY KEY (blob_id, seq)
    );

    CREATE TABLE IF NOT EXISTS trash_pages (
      page_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trash_pages_deleted ON trash_pages(deleted_at, page_id);
  `);

  const blockColumns = db.prepare('PRAGMA table_info(blocks)').all() as unknown as Array<{ name: string }>;
  if (!blockColumns.some((column) => column.name === 'page_parent_id')) {
    db.exec('ALTER TABLE blocks ADD COLUMN page_parent_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_blocks_page_parent ON blocks(page_parent_id, position)');
  // P3-06: tag rename/delete and tag-scoped maintenance scan blocks by tag.
  // Hot read paths scan the in-memory corpus; this index is for those writes.
  db.exec('CREATE INDEX IF NOT EXISTS idx_blocks_tag ON blocks(tag)');

  const opColumns = db.prepare('PRAGMA table_info(op_log)').all() as unknown as Array<{ name: string }>;
  if (!opColumns.some((column) => column.name === 'redo_of')) {
    db.exec('ALTER TABLE op_log ADD COLUMN redo_of INTEGER');
  }

  const connectionColumns = db.prepare('PRAGMA table_info(connections)').all() as unknown as Array<{ name: string }>;
  if (!connectionColumns.some((column) => column.name === 'token_hash')) {
    db.exec('ALTER TABLE connections ADD COLUMN token_hash TEXT');
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_token_hash ON connections(token_hash) WHERE token_hash IS NOT NULL',
  );

  const insertReadme = db.prepare(
    'INSERT INTO readme (table_name, description) VALUES (?, ?) ON CONFLICT(table_name) DO UPDATE SET description = excluded.description',
  );
  for (const [tableName, description] of README_ROWS) insertReadme.run(tableName, description);
  migrateLegacyTrash(db);
  db.exec('PRAGMA user_version = 1;');
}

/**
 * Move the old local-only trash array into notebook content. A well-formed
 * array is migrated in one transaction and then removed from sync_state. An
 * unreadable value is left alone and ignored so opening the notebook never
 * crashes. Invalid entries inside an array are skipped.
 */
function migrateLegacyTrash(db: DatabaseSync): void {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get('trash.pages') as
    | { value: string }
    | undefined;
  if (!row) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  const entries = sortTrashEntries(
    parsed
      .map((candidate) => normalizeTrashEntry(candidate))
      .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null),
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO trash_pages (page_id, title, deleted_at, snapshot_json) VALUES (?, ?, ?, ?)',
    );
    for (const entry of entries) {
      insert.run(entry.pageId, entry.title, entry.deletedAt, canonicalTrashSnapshot(entry.snapshot));
    }
    db.prepare('DELETE FROM sync_state WHERE key = ?').run('trash.pages');
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the migration error.
    }
    throw error;
  }
}

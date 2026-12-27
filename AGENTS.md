# AGENTS.md

Read `README.md` before you change code. It describes the data model, MCP tools, sync, and what v0.2 promises.

## Commands

- `pnpm install`
- `pnpm build`
- `pnpm typecheck`
- `pnpm test` runs core, MCP, and sync tests.
- `pnpm test:e2e` builds the desktop app and runs Playwright against Electron, the stdio MCP server, and a real sync server.
- `pnpm verify` runs `pnpm test` and `pnpm test:e2e`.

Run `pnpm typecheck` and the relevant tests after each change. Run `pnpm test:e2e` after any change to the renderer, editor, preload, or main process.

## Layout

- `packages/core/src/notebook.ts` owns all reads and writes. `packages/core/src/db.ts` owns the schema and `readme` rows. `packages/core/src/schema.ts` owns field validation and tag defaults. `packages/core/src/sync.ts` owns sync keys, snapshot encryption, and push and pull calls.
- `packages/mcp/src/server.ts` registers the six MCP tools. `packages/mcp/src/cli.ts` parses `--notebook` and `--connection`.
- `packages/sync-server` stores encrypted snapshot revisions in SQLite. `packages/sync-server/src/server.ts` owns the HTTP routes and conflict check.
- `apps/desktop/src/main/index.ts` opens one `Notebook` and exposes IPC handlers. `apps/desktop/src/preload/index.ts` exposes `window.endpaper`. The renderer lives in `apps/desktop/src/renderer`, and `SyncDrawer.tsx` is the Sync panel.
- `apps/desktop/src/mcp/cli.ts` builds to `dist/mcp/cli.cjs` for the installed app. `apps/desktop/resources/endpaper-mcp.cmd` sets `ELECTRON_RUN_AS_NODE=1` and runs that bundle through the app executable. `apps/desktop/e2e/packaged-smoke.mjs` starts the unpacked packaged app and calls its bundled MCP server.
- `apps/desktop/e2e/verify.mjs` is the acceptance test. `apps/desktop/e2e/smoke.mjs` is a quick launch check.

## Invariants

- One notebook is one SQLite file. Use `node:sqlite`. Do not add a native SQLite dependency.
- Every user and agent write appends to `op_log`. Agent writes use `actor_kind = 'agent'` and the connection name as `actor_name`. Pending writes change no entity rows until `approveOp`. Undo appends a new inverse op and marks the original `reverted`.
- `entities.id` equals the owning block id. The block tree uses `parent_id` and `position`. The editor sends a flat depth list to `savePage`, and `savePage` computes parents.
- Tag names are normalized to lowercase without `#`. Unknown tags are created with an empty field list.
- Sidebar tag buttons and document tag pills open the table for that tag. `TableView` and `BoardView` accept any tag schema. `BoardView` groups by the first choice field in the schema.
- Page create, rename, and delete append `create_page`, `rename_page`, or `delete_page` to `op_log`. A deleted page stores a full subtree snapshot so undo restores its blocks and entity fields.
- Tag schema edits append `update_tag_schema` with old and new field lists plus entity field snapshots, so undo restores both the schema and the field values.
- Sync snapshots contain tags, pages, blocks, entities, `op_log`, and connections in canonical order. They never contain `sync_state`, the derived key, the token, or sync config.
- `sync_state` is local only. `baseLocalHash` compares `snapshotHash(exportSyncSnapshot(...))`, which detects approval status changes that add no new op id.
- Sync encryption uses scrypt with the notebook id as salt, AES-256-GCM with the notebook id as AAD, and deflate before encryption. The server stores opaque envelopes and must never receive the passphrase or plaintext.
- Sync server TLS uses `--cert` and `--key` PEM files. Scoped tokens come from `--tokens`, a JSON map from token to "*" or a notebook id array. Unknown or missing tokens return 401. A known token without access to that notebook returns 403. `--token` stays a global bearer token.
- `syncNow` without force pushes local-only changes, pulls remote-only changes, and runs a three-way merge against `sync_state.baseSnapshot` when both sides changed. Different fields, blocks, and pages merge. Same-field edits with different values, delete-versus-edit, and older op log edits return a conflict. Forced pull replaces local state. Forced push overwrites remote.
- `packages/core/src/sync-merge.ts` owns the three-way merge. Remote-only new ops get fresh ids after colliding local ids, and `revert_of` and `reverted_by` references are remapped with them.
- `sync_state.autoSync` is local only, defaults to on once sync is configured, and can be toggled from the Sync drawer. The desktop timer in `App.tsx` skips ticks while `sync_state` config is missing, auto-sync is off, a save is pending, the editor or an input has focus, or an unresolved auto-sync conflict is showing. `ENDPAPER_SYNC_INTERVAL_MS` overrides the 15 second interval for tests.
- `README_ROWS` in `packages/core/src/db.ts`, the `readme` table, and the README table list must agree.
- MCP tool names and the six-tool list are a contract. Update `packages/mcp/src/server.ts`, `README.md`, and tests together.
- MCP uses stdio only. Write logs to stderr, never stdout.
- The renderer reaches the main process only through `window.endpaper`.
- Desktop runtime code is bundled into `dist` by Vite and esbuild. Desktop packages stay in `devDependencies` so electron-builder packages only `dist` and `package.json`. In a packaged app, `AppInfo.mcpMode` is `bundled` and `mcpExecutable` points to `resources/endpaper-mcp.cmd`. Do not run MCP over Electron's GUI main process stdin; use the bundled CLI with `ELECTRON_RUN_AS_NODE=1`.
- `pnpm package:win` writes the NSIS installer under `apps/desktop/release/`, which is gitignored. `pnpm --filter @endpaper/desktop smoke:packaged` requires that build and checks the packaged app plus the MCP wrapper. The sync server is not part of the installer.
- Renderer-owned UI copy goes through `useI18n().t()` in `apps/desktop/src/renderer`. Update English source strings and the Simplified Chinese dictionary in `i18n.tsx` together. Notebook data and test ids stay untranslated. Stored enum values keep their values; translate visible enum labels only.
- `SearchHit` in `packages/core/src/types.ts` is the public search result shape. `Notebook.search(query, limit?)` returns pages first, then entities, then blocks in notebook order, matches case-insensitive literal substrings, never returns an entity block twice, and defaults to 20 results clamped to 1..50. Search uses existing tables only, with no FTS table or migration. The sidebar search uses `data-testid="global-search"`, `data-testid="search-results"`, and `data-testid={`search-hit-${kind}-${id}`}` and reaches core only through `window.endpaper.search`.
- Inline queries: `InlineQuerySpec` is `{ version: 1, tag, filter, sort, direction: 'asc' | 'desc', limit }` in `packages/core/src/types.ts`. A query block has `kind = 'query'`, `tag = null`, and canonical spec JSON in `text`; `savePage` rejects invalid JSON or shape. `parseInlineQuery` and `runInlineQuery` live in `packages/core/src/inline-query.ts`, exported from `@endpaper/core` and the browser-safe `@endpaper/core/inline-query` entry. `parseInlineQuery` defaults missing `filter` to `''`, `sort` to `'name'`, `direction` to `'asc'`, and `limit` to 10, clamps limit to 1..50, and returns null for invalid input. `runInlineQuery` scopes to the exact tag, filters case-insensitively on entity name and field values, sorts by name or a schema field key (numeric compare for number/rating, empty values last), honors direction and limit, and never mutates inputs. `Notebook.search` skips query blocks. The editor blocks Enter and Backspace on query blocks, keeps their JSON hidden and non-editable, and skips them in markdown-prefix and `#tag` normalization. UI test ids: `add-query`, `query-edit-${id}`, `query-remove-${id}`, `query-tag-${id}`, `query-filter-${id}`, `query-sort-${id}`, `query-direction-${id}`, `query-limit-${id}`, `query-save-${id}`, `query-cancel-${id}`, `inline-query-${id}`, `inline-query-count-${id}`, `inline-query-empty-${id}`, `inline-query-row-${id}-${entityId}`; query blocks keep `block-${id}` and `data-depth`. Markdown export writes a summary line; JSON export keeps the stored block.
- Saved views: `SavedView` in `apps/desktop/src/renderer/savedViews.ts` is `{ id, tag, name, kind: 'table' | 'board', filter, sortField, sortDirection: 'asc' | 'desc', columns, createdAt }`; `columns` is `'name'` plus schema field keys, and Name is always visible. They are a local UI preference in `localStorage` key `endpaper.savedViews`, a JSON map keyed by notebook path, not SQLite, sync snapshots, or exports. Invalid JSON or records are ignored. `TableView` and `BoardView` accept `notebookPath`, share `SavedViewsBar`, and do not auto-apply a view on mount. Test ids: `view-bar`, `saved-view-${id}`, `view-delete-${id}`, `save-view-open`, `view-name-input`, `view-save-submit`, `view-cancel`, `view-error`, `columns-toggle`, `column-checkbox-${key}`, `board-sort-field`, `board-sort-direction`. Table sorts only by visible columns or Name. Board keeps its first-choice grouping, its columns cover card fields and the rating footer, and sort ties break by name then id.
- Links and mentions: `MentionRef` is `{ kind: 'page' | 'entity'; id: string }`. Stored block text uses stable `@[page:<pageId>]` and `@[entity:<entityId>]` tokens. Ids are non-empty and contain no whitespace or `]`. Labels are never stored and resolve from the current page title or entity name. `parseMentions`, `mentionToken`, `splitMentions`, `renderMentions`, and `stripMentions` live in browser-safe `packages/core/src/mentions.ts`, exported from `@endpaper/core` and `@endpaper/core/mentions`. The editor's `mention` inline atom stores the token through `editorToBlocks`; query blocks stay raw JSON and never parse mentions. Markdown export writes readable `@Label` text; JSON and sync snapshots keep the token text with no new snapshot fields.
- `Notebook.getPageLinks(pageId)` returns `PageLinks { outgoing: OutgoingLink[]; backlinks: Backlink[] }`, where `OutgoingLink` is `{ kind, id, label, exists }` and `Backlink` is `{ blockId, pageId, pageTitle, snippet }`. Outgoing targets are unique in first-seen order. Backlinks scan non-query content blocks on every page, include self-mentions, ignore page rows, and render labels in snippets. The read performs no writes or `op_log` entries. `window.endpaper.getPageLinks(pageId)` reaches it through IPC and preload. UI test ids: `mention-menu`, `mention-option-${kind}-${id}`, `mention-${kind}-${id}`, `page-links`, `backlink-${blockId}`, `outgoing-link-${kind}-${id}`, and the empty and loading states `mention-menu-empty`, `page-links-loading`, `page-links-error`, `page-links-outgoing-empty`, `page-links-backlinks-empty`.

## Docs and commits

- Write docs and commit messages in plain technical English. Use sentence case headings, short sentences, and no em dashes.
- Keep README claims tied to a command or a test result. Update counts when tests change.

# AGENTS.md

Read `README.md` before you change code. It describes the data model, MCP tools, and what v0.1 promises.

## Commands

- `pnpm install`
- `pnpm build`
- `pnpm typecheck`
- `pnpm test` runs core and MCP tests.
- `pnpm test:e2e` builds the desktop app and runs Playwright against Electron and the stdio MCP server.
- `pnpm verify` runs `pnpm test` and `pnpm test:e2e`.

Run `pnpm typecheck` and the relevant tests after each change. Run `pnpm test:e2e` after any change to the renderer, editor, preload, or main process.

## Layout

- `packages/core/src/notebook.ts` owns all reads and writes. `packages/core/src/db.ts` owns the schema and `readme` rows. `packages/core/src/schema.ts` owns field validation and tag defaults.
- `packages/mcp/src/server.ts` registers the six MCP tools. `packages/mcp/src/cli.ts` parses `--notebook` and `--connection`.
- `apps/desktop/src/main/index.ts` opens one `Notebook` and exposes IPC handlers. `apps/desktop/src/preload/index.ts` exposes `window.endpaper`. The renderer lives in `apps/desktop/src/renderer`.
- `apps/desktop/e2e/verify.mjs` is the acceptance test. `apps/desktop/e2e/smoke.mjs` is a quick launch check.

## Invariants

- One notebook is one SQLite file. Use `node:sqlite`. Do not add a native SQLite dependency.
- Every user and agent write appends to `op_log`. Agent writes use `actor_kind = 'agent'` and the connection name as `actor_name`. Pending writes change no entity rows until `approveOp`. Undo appends a new inverse op and marks the original `reverted`.
- `entities.id` equals the owning block id. The block tree uses `parent_id` and `position`. The editor sends a flat depth list to `savePage`, and `savePage` computes parents.
- Tag names are normalized to lowercase without `#`. Unknown tags are created with an empty field list.
- Sidebar tag buttons and document tag pills open the table for that tag. `TableView` and `BoardView` accept any tag schema. `BoardView` groups by the first choice field in the schema.
- Page create, rename, and delete append `create_page`, `rename_page`, or `delete_page` to `op_log`. A deleted page stores a full subtree snapshot so undo restores its blocks and entity fields.
- Tag schema edits append `update_tag_schema` with old and new field lists plus entity field snapshots, so undo restores both the schema and the field values.
- `README_ROWS` in `packages/core/src/db.ts`, the `readme` table, and the README table list must agree.
- MCP tool names and the six-tool list are a contract. Update `packages/mcp/src/server.ts`, `README.md`, and tests together.
- MCP uses stdio only. Write logs to stderr, never stdout.
- The renderer reaches the main process only through `window.endpaper`.

## Docs and commits

- Write docs and commit messages in plain technical English. Use sentence case headings, short sentences, and no em dashes.
- Keep README claims tied to a command or a test result. Update counts when tests change.

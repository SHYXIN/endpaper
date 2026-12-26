# Endpaper

Endpaper is an open-source, local-first notebook. It mixes paragraphs and outlines on one page, turns tagged blocks into entities with typed fields, and shows the same entities as a table or a board. Each notebook is one SQLite file you own.

Status: **v0.1 alpha** under AGPL-3.0. Sync, sharing, and packaging are not in this release.

![Endpaper document view](docs/screenshots/document.png)

## What works in v0.1

- Local notebook in one SQLite file. No account and no network access are needed.
- Paragraphs, headings, bullets, and tasks on one page. Blocks indent, fold, and save as you type.
- Typing `#tag` at the end of a block turns that block into an entity. The seeded tags `#book`, `#task`, and `#project` carry typed fields.
- Edit a field from the chip dialog in the document or from the table. Both views read and write the same row.
- Every tag in the sidebar opens a table and a board. Table view sorts by any column and filters by text. Board view groups entities by the tag's first choice field, such as `Status`, and filters by text.
- **Tag settings** in Table or Board view adds, removes, and changes typed fields for any tag. Schema changes are logged in History and can be undone.
- Append-only change log with per-change undo. History lists changes from you and from agents.
- Pages can be created, renamed, and deleted. Page changes are logged and undoable.
- Local stdio MCP server with six tools. Agent writes use a named connection, are attributed in History, and wait for approval by default.
- Export the whole notebook to Markdown and JSON. The SQLite file includes a `readme` table that describes each table.

![Table view](docs/screenshots/table.png)
![Board view](docs/screenshots/board.png)
![History with a pending agent change](docs/screenshots/history-approval.png)

## Quick start

Requirements: Node.js 24 or newer and pnpm 11. Tested on Windows 11 with Node 24.24, Electron 45.8.2, and SQLite 3.54.

From the repository root:

```powershell
pnpm install
pnpm build
pnpm start
```

If `pnpm install` skips the Electron download, run `pnpm approve-builds --all` and `node apps/desktop/node_modules/electron/install.js`.

By default the app opens `Documents/Endpaper/Notebook.sqlite`. To use another file, set `ENDPAPER_NOTEBOOK` before you start the app.

```powershell
$env:ENDPAPER_NOTEBOOK = "D:\notes\Notebook.sqlite"
pnpm start
```

The app opens a seeded notebook on first run. Use **New page** in the sidebar to add a page.

In the sidebar, hover a page and use the pencil button to rename it or the cross button to delete it. Deleting a page asks for confirmation. A deleted page can be restored from **History** with **Undo this**, including its blocks and entity fields.

## Use the editor

- Press **Enter** to insert a new block below the cursor. Press **Tab** to indent the block under the block above it. Press **Shift+Tab** to outdent it.
- Click the arrow in the block gutter to fold or unfold its children.
- Type `#book`, `#task`, or `#project` at the end of a block, then press **Space**, **Tab**, **Enter**, or click outside the block. The tag moves into a pill and the block gets the tag fields. Any other `#tag` creates a tag with no fields yet.
- Start a block with `# ` and text to make a heading. Start a block with `- ` and text to make a bullet.
- Click a field chip under a tagged block to open the field editor. Click a task checkbox to toggle `Status` between `To do` and `Done`.
- Click a tag pill in the document or a tag in the sidebar to open that tag's table. Switch between **Table** and **Board** for the same tag.
- In **Table** view, edit text fields and choice fields directly in cells. Click a column header to sort. Use the filter box to narrow rows. The table updates the same entity that the document chip shows.
- In **Board** view, use the filter box to narrow cards.
- Open **Tag settings** from Table or Board view to add or change fields for the active tag. A new tag created by typing `#idea` starts with no fields until you add them here.

## Connect an agent with MCP

1. Open **Connections** in the top bar.
2. Add a connection name, for example `claude`. New connections use **Approval required**.
3. Point your MCP client at the command shown in the connection card. The command has this shape:

```text
node "<repo>/packages/mcp/dist/cli.js" --notebook "<path>/Notebook.sqlite" --connection "claude"
```

Example MCP client config:

```json
{
  "mcpServers": {
    "endpaper": {
      "command": "node",
      "args": [
        "C:\\path\\to\\endpaper\\packages\\mcp\\dist\\cli.js",
        "--notebook",
        "C:\\Users\\you\\Documents\\Endpaper\\Notebook.sqlite",
        "--connection",
        "claude"
      ]
    }
  }
}
```

The MCP server and the desktop app open the same SQLite file. The app polls the change log and refreshes when an agent writes.

### Tools

| Tool | Access | Purpose |
|---|---|---|
| `list_tags` | read | List tags, their typed fields, and entity counts. |
| `search_entities` | read | Find entities by tag and text. |
| `get_entity` | read | Read one entity with all field values. |
| `create_entity` | write | Create a tagged block and entity. |
| `update_entity_fields` | write | Change one or more typed fields on an entity. |
| `get_recent_changes` | read | Read recent rows from `op_log`, optionally by status. |

### Write policy

Each connection has a policy in the **Connections** panel.

- **Approval required** is the default. A write becomes a `pending` row in `op_log` and the entity stays unchanged. Open **History**, read the summary, then choose **Approve** or **Reject**. **Approve all** and **Reject all** apply to every pending row.
- **Direct write** applies the change immediately. The change keeps the connection name as its author. **Undo this** in History reverses one change and marks the original row `reverted`.

Every write row records `actor_kind`, `actor_name`, the field, the old value, and the new value. An undo adds a new inverse row with `revert_of` set to the original row id.

## Data file

Every notebook is one SQLite file in WAL mode. Open it with any SQLite tool. The `readme` table describes every table in plain text.

| Table | Contents |
|---|---|
| `blocks` | Pages (`kind = 'page'`, `parent_id` is null) and all content blocks. `parent_id` builds the outline tree. `position` orders siblings. |
| `tags` | Tag names plus `schema_json`, a JSON array of typed field definitions. |
| `entities` | One row per tagged block. `id` equals the block id. `fields_json` stores field values. |
| `op_log` | Append-only change log for people and agents. Columns include `actor_kind`, `actor_name`, `action`, `field`, `old_value`, `new_value`, `status`, `batch_id`, `revert_of`, and `reverted_by`. |
| `connections` | Agent connection names and write policies (`approval` or `direct`). |
| `readme` | One row per table with a short description. |

Click **Export MD + JSON** to write both formats under `Exports/` next to the notebook file. Markdown keeps page headings, indentation, tasks, tags, and field values. JSON includes tags, pages, blocks, entities, the change log, and connections.

## How it is put together

```text
endpaper/
  packages/core/      TypeScript data layer on node:sqlite
  packages/mcp/       stdio MCP server and CLI
  apps/desktop/       Electron main, preload, and React + TipTap renderer
  docs/screenshots/   Selected screenshots from the E2E run
```

- `packages/core` owns the schema, validation, change log, undo, approvals, connections, and exports. All writes go through one `Notebook` instance API.
- `apps/desktop/src/main` opens one `Notebook`, registers IPC handlers, and creates the window. The preload script exposes a typed `window.endpaper` API through `contextBridge`.
- `apps/desktop/src/renderer` is React. The editor is TipTap with one custom top-level `block` node. Depth values stay in the editor, and `savePage` turns the flat block list into `parent_id` and `position` rows.
- `packages/mcp` wraps the same `Notebook` API in a stdio MCP server. It writes logs to stderr only, so stdout stays clean for the protocol.

## Tests

```powershell
pnpm test          # core and MCP unit/integration tests
pnpm test:e2e      # builds the app, drives Electron and the real stdio MCP server
pnpm verify        # runs both
pnpm typecheck     # tsc for core, MCP, and desktop
```

On 2026-12-26, `pnpm test` passed 16 core tests and 6 MCP tests. `pnpm test:e2e` passed 10 checks with zero console errors. The E2E script covers these points:

1. The app boots offline from one local SQLite file and the `readme` table lists all six tables.
2. **Enter** adds a block, **Tab** indents it, the saved row stores the new parent, and the fold arrow hides and restores the child.
3. Typing `Dune #book` creates a `#book` entity with default fields. Editing `Status` in the chip dialog updates the table. Editing `Status` in the table updates the document chip.
4. A task tag pill opens the `#task` table and board with the expected counts. The `#book` table filters, sorts with `aria-sort`, and restores all rows. The board groups by `Status` and filters cards.
5. A new page accepts text, renames from the sidebar, deletes with confirmation, and returns with its block content after **Undo this** in History.
6. A new `#idea` entity opens its table. **Tag settings** adds a choice field and a number field, existing entities get defaults, the table edits the new field, and the document chip shows the change.
7. A connection added through the UI defaults to approval. The MCP server reads entities. A queued agent change waits in History, then applies after **Approve**.
8. A direct connection applies an agent change at once. History shows the agent name, **Undo this** restores the old value, and an agent-created entity appears in the document.
9. Export writes Markdown and JSON files under `Exports/` with the expected blocks and entities.

The E2E run writes screenshots to `apps/desktop/e2e-artifacts/` (ignored by git). The README uses copies in `docs/screenshots/`.

## Known limits and next steps

- Sync, sharing, and a web app are not built. The first sync target is self-hosted sync with end-to-end encryption and the same History approval flow.
- Tags cannot be renamed or deleted yet. A new custom tag starts with no fields until you add them in **Tag settings**.
- Custom tags with no fields have only a Name column in Table and a single All column in Board.
- Pages cannot be reordered yet.
- Undoing a delete restores that block alone. Deleting a parent logs one undo entry per descendant. Undoing a block creation that later gained children removes the children too, with no separate undo entry for each child.
- Changing a block's tag resets its fields to the new tag defaults.
- MCP runs through Node and relies on a local trust model. A connection name identifies the agent and sets its write policy. There is no per-connection token or user account.
- Only Windows was tested. There is no installer or auto-update yet.

## License

AGPL-3.0-only. See [LICENSE](LICENSE).

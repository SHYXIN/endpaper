# Endpaper

Endpaper is an open-source, local-first notebook. It mixes paragraphs and outlines on one page, turns tagged blocks into entities with typed fields, and shows the same entities as a table, board, calendar, or gallery. Each notebook is one SQLite file you own.

Status: **v0.2 alpha** under AGPL-3.0. Self-hosted encrypted sync with opt-in accounts, read-only or edit share links, page comments, live revision notifications, per-change redo and local named versions, a read-only web reader installable as a PWA, and a custom-branded Windows installer with update plumbing are in. macOS and Linux package targets are configured for CI but have not been built here. Native iOS and Android packages are not built.

![Endpaper document view](docs/screenshots/document.png)

## What works in v0.2

- Local notebook in one SQLite file. No account and no network access are needed.
- Paragraphs, headings, bullets, and tasks on one page. Blocks indent, fold, and save as you type.
- **Editor breadth.** Quotes, fenced code blocks, dividers, text links, multi-block selection, and drag reorder work in the document. Start a block with `> ` for a quote, three backticks followed by a space or newline for code, or type `---` for a divider. Code blocks are monospace and Enter or Shift+Enter adds a line. Gutter checkboxes select blocks and **Delete selected** removes them together; gutter drag handles move a block and its subtree before or after another block. **＋ Link** inserts an http/https link at the cursor or over the selection, stores it as Markdown text, and opens it in the system browser.
- Typing `#tag` at the end of a block turns that block into an entity. The seeded tags `#book`, `#task`, and `#project` carry typed fields.
- Edit a field from the chip dialog in the document or from the table. Both views read and write the same row.
- **Inline views** embed a live filtered view of one tag inside a document block. **＋ Inline view** appends a block with the first tag, filter empty, sort by name, ascending, limit 10. **Edit** changes the tag, filter, sort, direction, and limit; **Remove** deletes the block. Rows open the field dialog, and editing or adding an entity rerenders the embedded results without reopening the page.
- Every tag in the sidebar opens its table. The top bar switches the active tag between table, board, calendar, and gallery. Table view sorts by any column and filters by text. Board view groups entities by the tag's first choice field, such as `Status`, and filters by text.
- **Bulk editing in Table.** Tick row checkboxes or the header checkbox for the currently filtered rows, then use the selection bar to set one editable field, change the tag, or delete the selected entities. A field change needs one shared tag and offers only source fields, never a formula or rollup. Deleting also removes each selected block's descendants. Each action is one History row and one **Undo this** restores the whole batch: old values, old tags and exact field maps, or the deleted blocks and entities.
- **Saved views** let a tag keep several named Table and Board views. Each view owns its filter, sort field and direction, and visible columns. **Save view** captures the current state, clicking a saved view reapplies it, and **Columns** hides table headers and cells, board card fields, or the rating footer. Name always stays visible. Board cards sort inside each first-choice group; number and rating fields sort numerically. Changing controls leaves the saved record alone until a new view is saved. Opening Table or Board starts from its default state, and the saved view list survives reloads. Calendar and Gallery are not saved-view kinds and keep only local, non-persistent view state.
- **Tag management** in **Tag settings** renames or deletes a tag and changes its icon and color. Rename updates block tags, entity tags, inline query specs, saved views, and relation field target tags in one undoable change; an existing name or invalid name is rejected instead of merging. Delete keeps the blocks as untagged text, removes their entity rows and field values, and drops saved views for that tag. Icon and color use the fixed palettes (icons `tag`, `book`, `check`, `project`, `star`, `flag`; colors `gray`, `green`, `blue`, `orange`, `red`, `purple`), save immediately, and appear in table and board headers, sidebar tags, document chips, and inline view headers. Tags are listed by name. All of these changes are logged in History and can be undone.
- **Tag settings** in any tag data view adds, removes, and changes typed fields for any tag. Schema changes are logged in History and can be undone.
- **Block metadata** retags an entity from the **Tag** selector in the field dialog. A field value is kept when the new tag schema defines the same key and accepts its value; missing or incompatible fields take the new default, and fields the new schema does not define are dropped. A new tag starts empty, untagging removes the entity row, and History undo restores the old tag with its exact old field map.
- **Relation fields** let one entity point to one entity of a target tag. **Tag settings** adds a `relation` field with a **Target tag** selector and rejects it without a target. The field dialog, table cells, board cards, document chips, and inline views show the target entity name and open the target entity's field dialog when clicked; the table also has a select with a **None** option to change or clear the link. Values live in `fields_json` as the target entity id or `''`, ride existing schema and sync snapshots, and are validated against an existing entity of the target tag. Renaming the target tag updates `targetTag` in every tag schema, including the renamed tag itself, and undo restores it.
- **Formula and rollup fields** derive read-only numbers from an entity's own fields or linked entities. **Tag settings** adds a `formula` field with a safe arithmetic expression over number, rating, or other computed fields (`+ - * /`, parentheses, unary signs, decimal literals) and a `rollup` field with a relation, a numeric/rating/formula/rollup target field of that relation's target tag, and Sum, Average, Minimum, Maximum, or Count. Values recompute on every read in the field dialog, document chips, table, board, inline views, search, MCP reads, JSON export, and Markdown field summaries. They are never written to `fields_json`; missing, invalid, cyclic, or divided-by-zero formulas show `—`. Definitions live only in the existing `schema_json` field definitions, ride sync snapshots, survive schema undo, and follow tag rename, relation retargeting, and target deletion (returning null when the target no longer resolves).
- **Date fields and calendar view.** **Tag settings** adds a `date` field. A value is now the date-only text `YYYY-MM-DD`, or empty, and is stored as source text with the empty default. The table and field dialog edit dates with `input[type=date]`; invalid calendar dates are rejected. **Calendar** uses the tag's first date field by default and offers a date-field selector when a tag has more than one. It opens on the earliest valid date's month, or the current month when none exist, and has previous/next month buttons, localized weekday headers, a Monday-first month grid, and an **Undated** section for empty or invalid dates. Clicking a dated chip or undated name opens that entity's field dialog. Entities dated outside the shown month stay off the grid.
- **Gallery view.** **Gallery** shows every entity of the active tag as a responsive, keyboard-focusable card. Each card shows its name, tag color and icon, and every schema field as readable text: formulas and rollups as computed values, relations as target names or **Missing entity**, ratings as stars, and dates as their ISO text. Empty values show `—`. The filter is case-insensitive over the name and displayed field values, including dates and relation labels. Opening Gallery or Calendar does not add a saved view.
- Append-only change log with per-change undo and redo. History lists changes from you and from agents, shows Redo only for the latest applied undo row, and keeps named versions and restore points for this notebook. See History, redo and versions.
- **Page hierarchy and trash.** The sidebar shows pages as a nested tree. A page's arrow buttons move it among its siblings, and its parent selector nests it under another page or moves it to the top level. Self-parenting and cycles are rejected. A page with child pages cannot be deleted until its children are moved or deleted. **Trash** in the sidebar keeps a full local snapshot of each deleted page: **Restore** brings back its blocks, entities, fields, inline queries, attachments, and mentions under its parent, and **Delete forever** removes the entry. Trash is local-only in `sync_state` key `trash.pages`, not in sync snapshots or exports. History undo of a delete removes its trash entry. Page changes are logged and undoable.
- **Global search** in the sidebar finds page titles, block text, entity names, and field values across the notebook. Results open their page in document view and scroll the matching block into view. Arrow keys move the active result, Enter opens it, and Escape clears the search.
- **Mentions and backlinks** let a block mention a page or entity with `@`. Type `@` and a query to filter page titles and entity names, then choose with ArrowUp, ArrowDown, and Enter, or dismiss the menu with Escape. A mention renders as an inline pill. Click a page mention to open its page, or an entity mention to open its owning page and scroll to the entity block. The links panel below the editor lists outgoing page and entity targets and backlinks with their source page and readable snippet. Click a backlink to return to the source page with its block highlighted. Labels resolve from the current page title or entity name, and missing targets are marked.
- **Attachments** add images and other files to a document with **＋ Attach file**. Images preview inline through a data URL; other files show a file card with name and size. **Rename** changes the stored name, **Remove** deletes the block, and **Open** copies the bytes to a temporary file under the OS temp directory and opens it with the default app. Files are capped at 5 MB and stored as base64 JSON in the block text, so undo, sync, and JSON export carry them. Markdown export writes an `Attachment: name` line.
- Local stdio MCP server with ten tools. The six existing entity tools keep their names and schemas; four scoped tools read pages and read or replace a tag's schema fields. Agent writes use a named connection, are attributed in History, and wait for approval by default. Each connection can have its own hashed local token.
- Export the whole notebook to Markdown and JSON. The SQLite file includes a `readme` table that describes each table.
- **Import** in the top bar reads CSV and Endpaper-shaped Markdown in the desktop app. CSV rows become one new page of tagged entity blocks in the selected tag, with typed fields mapped by key or label. Invalid rows are skipped with row-numbered errors while later rows still import. Markdown restores pages, headings, paragraphs, bullets, tasks, quotes, fenced code, dividers and ` #tag [Field: value, ...]` entity suffixes. Warnings and skips are shown in the dialog.
- Optional self-hosted sync over encrypted snapshots. The server stores ciphertext only. **Sync now** pushes, pulls, or reports a conflict. Auto-sync runs on a timer and on live revision notifications while the app is open, and a conflict shows a banner under the top bar. The Sync drawer can prune old server snapshots and resolve same-field, delete-versus-edit, and older change-log conflicts one at a time. With `--accounts`, the sync server also has users, single-use invitations, owner/editor/viewer notebook roles, and a management UI at `/ui`.
- **Share links.** With `--accounts`, a notebook owner can create a Viewer read-only or Editor link, choose a 7-day, 1-day, or never-expiring policy, copy the one-time link, list roles and statuses, and revoke it. Recipients open a self-contained landing page and use its server URL, notebook id, share token, and passphrase shared out of band in the desktop Sync drawer. The server stores only the token hash and ciphertext.
- **Page comments.** Open **Comments** beside the page title in the document to read or add flat, page-level comments. Bodies are trimmed plain text from 1 to 2000 characters, and each comment shows its author, time, and body. Comments live in the notebook's `comments` table and JSON export, ride the encrypted sync snapshot, and are never sent to the sync server as plaintext. Adding one writes an `add_comment` row in History, and **Undo this** removes that comment. There are no replies, edits, deletes, or resolve states.
- **Live updates.** With sync configured and Auto-sync on, the desktop app keeps an authenticated Server-Sent Events connection to `/v1/notebooks/:id/events`. Revision events contain only a revision number, and each one runs the normal sync pull/merge flow without waiting for the timer. Live pulls still wait while the editor or an input has focus, a save is pending, or the conflict banner is showing. The Sync drawer shows a small live status line.
- **Read-only web reader and PWA.** The sync server always serves `/app` (and `/app/`) with a browser reader that fetches an encrypted snapshot, derives the key and decrypts it in the browser, and shows pages, blocks, comments, search, tags and entity cards. It installs as a responsive PWA with an offline app shell only. Accounts, share and legacy tokens all work. See Web and mobile (PWA).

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

In the sidebar, hover a page and use the pencil button to rename it or the cross button to delete it. Deleting a page asks for confirmation. A deleted page can be restored from **History** with **Undo this**, including its blocks and entity fields, or later from **Trash**. History undo removes the page's trash entry. A page with child pages cannot be deleted until its children are moved or deleted. Trash entries live only in this notebook file and are not exported or synced.

## Windows installer

Download the latest Windows x64 installer from the GitHub releases page, or build one from source:

```powershell
pnpm install
pnpm package:win
```

The installer is written to `apps/desktop/release/Endpaper-Setup-0.2.0-alpha.1.exe` (ignored by git). The packaged app does not need Node.js. It includes the MCP server. In **Connections**, the installed app shows a command that points to `resources\endpaper-mcp.cmd`, a wrapper that runs the bundled MCP code through the app's own Electron runtime. No separate Node install is needed for agents either.

The sync server is not included in the installer. Run it from the repository with Node.js, or deploy it separately.

To check a packaged build:

```powershell
pnpm --filter @endpaper/desktop smoke:packaged
```

This starts `apps/desktop/release/win-unpacked/Endpaper.exe`, checks the Connections command, then launches the bundled MCP CLI through its wrapper and calls `list_tags` and `search_entities`.

## Platform releases

Endpaper has release targets for Windows x64 (NSIS), macOS x64 and arm64 (dmg and zip), and Linux x64 (AppImage and deb). The electron-builder configuration is in `apps/desktop/package.json`. The Endpaper mark and its generated assets live in `apps/desktop/build`: `icon.svg` is the source, with a 1024 px `icon.png`, a 16-256 px `icon.ico`, a multi-resolution `icon.icns`, and Linux size PNGs. `pnpm dist:check` validates those assets, the build targets, signing settings, publisher, updater dependency, and workflow.

```powershell
pnpm package:win       # NSIS x64 -> apps/desktop/release/Endpaper-Setup-<version>.exe
pnpm package:mac       # dmg + zip for x64 and arm64
pnpm package:linux     # AppImage + deb for x64
pnpm package:linux:dir # unpacked Linux x64 directory
pnpm dist:check        # static release configuration check
```

Only the Windows x64 package has been built and smoke tested on this Windows host. The macOS and Linux targets are configured for GitHub's native runners and have not been run here. Windows builds are unsigned until signing credentials exist.

`.github/workflows/release.yml` runs on `workflow_dispatch` and on `v*` tags. A tag push matching the desktop version packages all three platforms, publishes a GitHub prerelease with installers, blockmaps, and `latest*.yml`, and uploads workflow artifacts. A manual dispatch builds and uploads without publishing unless `publish` is checked from the matching tag. Publishing uses `GH_TOKEN` or the built-in GitHub token with contents write. Optional signing secrets are `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` (or `CSC_LINK` and `CSC_KEY_PASSWORD`), `MAC_CSC_LINK` and `MAC_CSC_KEY_PASSWORD` (or the generic pair), and the Apple ID notarization trio `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`. Missing secrets leave the build unsigned rather than failing it; the Windows no-secret path was verified locally, while the workflow and macOS path are configuration only until CI runs. The repository has no signing secrets configured. See [docs/RELEASE.md](docs/RELEASE.md) for the exact secret and tag contract.

On a clean Windows runner or VM, `pnpm verify:installer` runs `pnpm package:win`, installs the NSIS installer silently into a unique temp directory with `/S /D=<temp>`, verifies installed resources and update metadata, runs the installed-app and bundled MCP smoke, then runs the silent uninstaller and checks removal. It refuses to run when an Endpaper install or process exists. Windows CI runs it after packaging with `ENDPAPER_INSTALLER_SKIP_BUILD=1`.

## Auto-update

The packaged app uses `electron-updater` and its GitHub publisher for `SHYXIN/endpaper`. The main process checks once at startup only when `app.isPackaged`; normal development and E2E launches make no update requests. The **Updates** button opens a drawer with localized status and three actions: **Check for updates**, **Download update**, and **Install and restart**. Nothing downloads or installs automatically. Statuses are `idle`, `checking`, `available`, `not-available`, `downloading`, `downloaded`, and `error`. Test ids are `update-status`, `update-check-button`, `update-download-button`, and `update-install-button`.

The preload API exposes `window.endpaper.checkForUpdates()`, `downloadUpdate()`, `installUpdate()`, `getUpdateStatus()`, and `onUpdateStatus(callback)`, which returns an unsubscribe function. A local dev check can be enabled with `ENDPAPER_UPDATE_DEV_FEED_URL`; E2E check 36 uses a local `latest.yml` and stops at `available` without downloading. `ENDPAPER_DISABLE_UPDATE_CHECK=1` disables checks for smoke tests.

Auto-update needs a new GitHub release containing `latest.yml` with the Windows installer and blockmap, `latest-mac.yml` with the zip and dmg, and `latest-linux.yml` with the AppImage. The existing `v0.2.0-alpha.1` release predates this plumbing and has no `latest.yml`, so installed builds cannot update from it. The new version must be greater semver than the installed one. Windows update signature verification stays enabled; it is meaningful only after a signing certificate is configured. When no update server is reachable, the drawer reports `error` and the app remains usable. Signed artifacts, a published update download, and actual update installation have not been verified.

## Use the editor

- Press **Enter** to insert a new block below the cursor. Press **Tab** to indent the block under the block above it. Press **Shift+Tab** to outdent it.
- Click **＋ Add block** below the editor to append a new top-level paragraph and place the caret in it.
- Click the arrow in the block gutter to fold or unfold its children.
- In the sidebar, use the ↑ and ↓ buttons to reorder a page among its siblings, or its parent selector to nest it under another page or move it to **Top level**. The page tree indents children and the sidebar scrolls for many pages.
- Open **Trash** under the page list to restore a deleted page or delete it forever. The trash panel is local to this notebook file.
- Type `#book`, `#task`, or `#project` at the end of a block, then press **Space**, **Tab**, **Enter**, or click outside the block. The tag moves into a pill and the block gets the tag fields. Any other `#tag` creates a tag with no fields yet.
- Type `@` in a block to open page and entity suggestions. Keep typing to filter by page title or entity name, use **ArrowUp** and **ArrowDown** to choose, **Enter** to insert a mention, or **Escape** to dismiss. Click a mention to open its page or the owning page of an entity.
- Click **＋ Attach file** to append an image or file at the end of the page. Images preview inline; each attachment card has **Open**, **Rename**, and **Remove**.
- Start a block with `# ` and text to make a heading. Start a block with `- ` and text to make a bullet.
- Start a block with `> ` for a quote, three backticks followed by a space or newline for a code block, or exactly `---` for a divider. Code blocks are monospace, and **Enter** or **Shift+Enter** adds a newline inside the block. Code, quote, and divider blocks do not take tags; mentions and links are not parsed inside code.
- Click **＋ Link** in the editor actions to open the link form. **Link text** starts from the selected text; with no selection, the text you type is inserted at the cursor. **URL** accepts only `http://` and `https://`. **Insert** stores `[label](url)` in the block text and closes the form; **Cancel** closes it without changing the block. Clicking a rendered link opens it in the system browser.
- Every block gutter has a selection checkbox and a drag handle beside the fold arrow. Check two or more blocks to show the selection bar, then click **Delete selected** to remove exactly those blocks in one save, or **Clear selection** to deselect. Drag a handle onto the upper or lower half of another block to move the dragged block and its children before or after that block's subtree. A multi-block selection does not change what a drag moves: only the dragged block's subtree moves.
- Click a field chip under a tagged block to open the field editor. Its **Tag** selector retags the block, keeps values that fit the new schema, and can remove the tag. Click a task checkbox to toggle `Status` between `To do` and `Done`.
- Click a tag pill in the document or a tag in the sidebar to open that tag's table. Switch between **Table**, **Board**, **Calendar**, and **Gallery** for the same tag.
- In **Table** view, edit text, choice, and date fields directly in cells. Date cells use a date picker that stores `YYYY-MM-DD`. Click a column header to sort. Use the filter box to narrow rows. The table updates the same entity that the document chip shows.
- To bulk edit, tick the checkbox in the leading column of two or more rows. The header checkbox selects or clears the rows that the current filter shows. The selection bar reports the selected count and offers a field selector with only editable source fields, a value control for that field type, **Apply to selected**, a tag selector with **No tag**, and **Delete selected entities**. Number and rating values apply as numbers, checkboxes as booleans, dates as `YYYY-MM-DD` text, and relations as the chosen target entity id. A field change requires all selected entities to share one tag. A tag change keeps compatible field values, gives missing or incompatible fields the new tag's default, and can use an existing or new tag. Delete also removes child blocks and does not ask for browser confirmation. Clearing selection or changing the filter does not write anything. Each batch is one History row; one **Undo this** restores every value, tag and field, or deleted block. Bulk controls exist only in Table view.
- In **Board** view, use the filter box to narrow cards.
- In **Calendar** view, use the arrows beside the month title to move between months. With several date fields, choose which one places the entities. Entities without a valid date appear under **Undated**.
- In **Gallery** view, use the filter to narrow cards and select a card or press Enter on it to edit its fields. Gallery keeps no sorting, column, or saved-view settings.
- Open **Tag settings** from any tag data view to add or change fields, rename or delete the tag, or change its icon and color. A new tag created by typing `#idea` starts with no fields until you add them here. Rename and delete ask the core to validate the change. Icon and color changes save right away. Delete asks for confirmation and explains that blocks stay untagged while entity fields are removed.

## History, redo and versions

History is the append-only `op_log`. **Undo this** on an applied row appends a new inverse row with `revert_of` set to the original and marks the original `reverted`. Undo rows cannot themselves be undone. **Redo** on a currently applicable undo row appends a new applied row with `redo_of` set to that undo row and with the original before/after payload. The redo row is a normal applied change: it has its own **Undo this** button, and undoing it creates a new undo row that can be redone again. Redo never rewrites the old undo row's payload; it marks that undo row `reverted` with `reverted_by` pointing at the redo row.

- `Notebook.redoOp(undoOpId, actor = HUMAN): OpRecord` is the core API (`window.endpaper.redoOp(id)` returns `{ state, op }`). It accepts only an undo row that is still applied, whose original row is still reverted by it, that has no existing redo row, and when no newer applied normal change exists. Undo and redo rows themselves do not clear another undo row's redo. Pending, rejected, normal applied, already-redone, and stale undo rows are rejected before any write. `OpRecord.redoOf` and `SyncSnapshotOp.redoOf` (optional for older snapshots) carry the link; `op_log` has a `redo_of` column that `migrate` adds to older files. Sync snapshots, JSON export/import, and three-way merge carry or remap it alongside `revert_of` and `reverted_by`.
- History summaries read `Undo of #12: ...` and `Redo of #34: ...`. The History drawer shows Redo as `data-testid="redo-op-${id}"` only for the latest applied undo row; applied rows with `revert_of` null keep `data-testid="undo-op-${id}"`. Rows also carry `data-revert-of` and `data-redo-of`.

Named versions and restore points are local snapshots. They live only in this notebook's SQLite `sync_state` key `versions` as an array of `VersionRecord`: `{ id, name, kind: 'named' | 'restore-point', createdAt, restoreOf?: { id, name }, snapshot: VersionContentSnapshot }`, where `VersionContentSnapshot` is `{ tags, pages, blocks, entities, comments, connections }` in the same shape sync snapshots use for those content arrays. A snapshot never includes `op_log`, `sync_state`, sync config, sync token, key, passphrase, connection tokens or their hashes, page trash, or local saved views. Versions are never in sync snapshots, JSON or Markdown export, and do not appear on another device.

- `Notebook.listVersions(): VersionInfo[]` returns metadata newest first; `VersionInfo` is `{ id, name, kind, createdAt, restoreOf? }`. `Notebook.saveVersion(name): VersionInfo` trims the name, requires 1 to 120 characters, rejects a duplicate name case-insensitively, and writes no op. `Notebook.deleteVersion(id): VersionInfo` removes one version or restore point and writes no op. There is no automatic count cap or pruning: saved versions stay until deleted.
- `Notebook.restoreVersion(id, actor = HUMAN): { version, restorePoint, op }` first saves an automatic restore point of the current content with `kind: 'restore-point'`, a name of `Before restoring <version name>` (with ` (2)`, ` (3)`, ... when that name is taken), and `restoreOf` naming the version that was restored. It then appends one applied `restore_version` op whose old/new values are `{ versionId, versionName, snapshot }` for the content before and after the restore, replaces every content row from the saved snapshot in the same transaction, and returns the new op. The auto restore point explains why it exists in the list and can be deleted like any other version. Restore leaves local trash, sync settings, and the version list alone.
- Restore is an explicit full replacement of content. It restores tags and schemas, pages and page hierarchy, blocks, entities and stored source fields, comments, and connections; edits made after the snapshot are replaced. It appends one op and never rewrites older `op_log` rows, so History is not rolled back and still shows the changes made since the snapshot. **Undo this** on the restore op restores the complete pre-restore content, and **Redo** reapplies the saved version. Restoring changes synced content, so the next normal sync snapshot carries the restored state. If the active page no longer exists after a restore, undo, or redo, the app falls back to the first remaining page; a missing active tag also falls back to the first tag or document view.
- History drawer test ids: `versions-panel`, `version-name-input`, `save-version`, `version-count`, `version-list`, `version-empty`, `version-${id}` (with `data-kind`), `restore-version-${id}`, `delete-version-${id}`, `version-reason-${id}`, and `version-error`. A restore point row shows its name, time, kind, and the version it was saved before. The panel stays usable at 1024 and 1440 widths, and all new copy uses `useI18n().t()` with English source and zh entries.

Undoing an editor delete restores the removed block **and its whole subtree** as one undoable unit. `savePage` logs one `delete_block` op per top-most removed block; its `oldValue` is the root snapshot plus `blocks: [...]` for the descendants in parent-before-child order, with their exact stored fields. Undo reinserts every block and entity row; redo removes the subtree again. Sibling position shifts that the same editor save also logged as `move_block` ops remain separate History rows. Undo of a block or entity creation that has since gained child blocks, or of a page creation that has since gained blocks added later, is refused with a descriptive error and writes nothing; undo the additions first. Old delete rows written before subtree snapshots still restore only the block they recorded. See Known limits for the remaining redo rules.

## Import CSV and Markdown

Click **Import** in the top bar next to **Export MD + JSON** and choose a `.csv`, `.md`, or `.markdown` file. The renderer reads the picked file text; the main process validates the request and calls `Notebook.importCsv` or `Notebook.importMarkdown`. Imports use the normal page, block and field write path, so History, sync and export include them. An import always creates new pages; it never overwrites an existing page or entity.

**CSV.** Pick a **CSV target tag**. Each valid row becomes a top-level tagged bullet on one new page. The optional page title defaults to `Imported <tag>`. A `Name` or `Title` header, case-insensitive, names the entity; with neither, the first column is the name. Other headers map to the target tag's field keys or labels, case-insensitive.

- Typed cells follow the field definition. `number` must be finite, `rating` an integer from 0 to 5, `checkbox` one of `true`/`false`/`1`/`0`/`yes`/`no`, `choice` one of the field options, and `date` a real `YYYY-MM-DD`. Text keeps its characters. Blank cells keep the field default.
- The tokenizer handles quoted commas, quoted newlines, doubled quotes and CRLF or LF records. Whitespace around unquoted cells is trimmed and empty rows are ignored. Row 1 is the header and the first data row is row 2.
- Unknown headers are ignored with warnings. Formula and rollup columns are read-only and ignored. A relation cell may be an entity id or a unique target entity name; an unresolved cell stays blank and adds a warning.
- A row with a missing name or any invalid typed cell is skipped with its row number, applies no fields, and later rows still import. If no row is valid, no page is created.
- If the target tag does not exist, it is created with text fields for the non-name columns using slugified keys. Values are preserved as text; typed preservation needs an existing tag schema. Imports handle at most 5000 data rows and report the first row over the limit as skipped.

**Markdown.** The parser reads the shape `exportMarkdown` writes. A `# Page title` at column 0 starts a new page. `## ` headings, paragraphs, `- ` bullets, `- [ ]` and `- [x]` tasks, `> ` quotes, fenced code blocks (including multiple lines and inner blank lines) and `---` dividers become blocks. Plain Markdown without a page heading becomes one `Imported Markdown` page. Duplicate page titles are allowed and two spaces of indentation per depth are kept.

- A trailing ` #tag [Label: value, ...]` on a heading, paragraph, bullet or task becomes an entity. Known tags map labels or keys case-insensitively and coerce typed values with the same rules as CSV. Missing or invalid values keep the schema default and add a warning; the block is kept.
- An unknown suffix tag is created with text fields for the parsed labels and the values are kept as text. A bare trailing `#tag` is treated as an entity only when that tag already exists; otherwise it stays text.
- A malformed entity suffix, an empty page heading, an empty heading or an unclosed code fence is recorded in the skipped list with its source line number while the page and valid blocks still import. Malformed field segments add warnings. A page title with no blocks is still created.
- `Attachment:` lines and inline query summary quotes are imported as plain paragraphs or quotes with warnings; attachments and live query specs are not restored.
- There is no Markdown frontmatter syntax.

The dialog shows the imported row or block count, page count, skipped entries and warnings. After a successful import the first new page opens behind the dialog so the result stays readable. Import is not streamed; the whole file is read into memory first.

## Language

The interface supports English and Simplified Chinese. Use the language selector at the right end of the top bar to switch. The choice is saved in `localStorage` under `endpaper.language` and defaults to English on a new install.

Switching language changes UI copy only. Notebook content, tag names, field definitions and values, and core-generated operation summaries and error or log messages are not translated. Stored enum values keep their existing values; the renderer translates their visible labels. The sync server pages (`/ui`, `/share/:token`, `/app`) are plain English only and do not follow the desktop language selector.

![Simplified Chinese interface](docs/screenshots/language-zh.png)

## Connect an agent with MCP

1. Open **Connections** in the top bar.
2. Add a connection name, for example `claude`. New connections use **Approval required** and start with no token.
3. Point your MCP client at the command shown in the connection card. The command has this shape:

```text
node "<repo>/packages/mcp/dist/cli.js" --notebook "<path>/Notebook.sqlite" --connection "claude"
```

A source checkout uses the `node` command above. An installed build shows the bundled `resources\endpaper-mcp.cmd` command instead.

If the connection has a token, add `--token "<your token>"` to the command, or set `ENDPAPER_CONNECTION_TOKEN` in the MCP client's environment. The command shown in Connections never embeds the actual token. `--connection-token` is accepted as an alias for `--token`.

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

A tokenized connection can pass the token through the client environment instead of the command line:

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
      ],
      "env": {
        "ENDPAPER_CONNECTION_TOKEN": "<your token>"
      }
    }
  }
}
```

The MCP server and the desktop app open the same SQLite file. The app polls the change log and refreshes when an agent writes.

### Tools

| Tool | Access | Input | Output |
|---|---|---|---|
| `list_tags` | read | none | `{ connection, tags }` with typed fields and entity counts. |
| `search_entities` | read | `{ tag?, query?, limit? }` | `{ connection, count, entities }`; `limit` defaults to 20. |
| `get_entity` | read | `{ id }` | `{ entity }` with derived formula and rollup values. |
| `create_entity` | write | `{ tag, text, fields? }` | `{ status, opIds, entity, message }`. |
| `update_entity_fields` | write | `{ id, fields }` | `{ status, opIds, entity, message }`. |
| `get_recent_changes` | read | `{ limit?, status? }` | `{ connection, changes }`; `limit` defaults to 20, `status` is `applied`, `pending`, `rejected`, or `reverted`. |
| `list_pages` | read | none | `{ connection, pages }`; `pages` is every `PageInfo { id, title, position, parentId }` in canonical `Notebook.listPages()` order. There is no paging. |
| `get_page` | read | `{ pageId }` | `{ connection, page, blocks }`; `blocks` is `{ id, parentId, position, kind, text, tag }` in tree pre-order and excludes the page row. A missing id or non-page id is a tool error. |
| `get_tag_schema` | read | `{ tag }` | `{ connection, schema }`; `tag` is normalized, and a missing tag is a tool error. |
| `update_tag_schema` | write | `{ tag, fields }` | `{ connection, status, opIds, schema, pendingSchema?, message }`; `fields` replaces the full field list of an existing tag. |

The six original tool names and input schemas are unchanged. `connection` is the connection record `{ name, policy, createdAt, hasToken }` for `list_tags`, `list_pages`, `get_page`, `get_tag_schema`, and `update_tag_schema`; tools that returned the connection name before still return it. The connection record never contains a token or its hash. Every tool reads the latest SQLite state on the call, so writes, policy changes, token rotation, and token revocation from another process apply without restarting the MCP server. Tool errors are MCP `isError` results with readable text and do not crash the server.

### Scoped reads and schema writes

- `list_pages`, `get_page`, and `get_tag_schema` are read-only and work for a connection with either policy. They read notebook content; they do not write `op_log`, tags, blocks, or entities. `get_page` is a scoped page-content read, not an entity edit.
- `update_tag_schema` accepts a complete `FieldDef[]` for an existing tag. It can add, remove, or change fields, and uses the same `normalizeTagFields` rules as the human **Tag settings** editor: key and label limits, option normalization, field defaults, relation `targetTag`, formula syntax, and rollup aggregate and field references. Invalid fields, an unknown tag, or a malformed field list returns an MCP error and writes no op. It cannot rename or delete a tag. Sending the same field list writes no op.
- Writes use the same approval or direct policy as entity writes. For an **Approval required** connection, the response has `status: "pending"`, `opIds` naming one pending `update_tag_schema` row, `schema` holding the current unchanged schema, and `pendingSchema` holding the proposed fields. Nothing changes in `tags` or `entities` until **Approve** in History. **Reject** leaves both untouched. Approval merges fields with the existing `fieldsForTagChange` rules and writes the new entity field map; existing fields keep compatible values, new fields take their default, and dropped fields are removed.
- For a **Direct write** connection the response has `status: "applied"` and the new `schema`; the change applies immediately. Both policy paths record `actor_kind = 'agent'` and the connection name. History summaries read `Agent <connection> updated the fields of #<tag> (N to M fields)`.
- Schema ops store old and new field lists plus old and new entity field snapshots. **Undo this** on an approved agent schema change restores the old schema and the old field maps; redo reapplies it. A pending op cannot be undone until approved, and a rejected op is final.

There is no per-tool allowlist beyond these scoped read and write tools. A connection can read all pages and all tag schemas and can replace any existing tag's field list when its policy allows writes. It cannot create, rename, or delete tags through MCP.

### Write policy

Each connection has a policy in the **Connections** panel.

- **Approval required** is the default. A write becomes a `pending` row in `op_log` and the entity stays unchanged. Open **History**, read the summary, then choose **Approve** or **Reject**. **Approve all** and **Reject all** apply to every pending row.
- **Direct write** applies the change immediately. The change keeps the connection name as its author. **Undo this** in History reverses one change and marks the original row `reverted`.

Every write row records `actor_kind`, `actor_name`, the field, the old value, and the new value. An undo adds a new inverse row with `revert_of` set to the original row id. Redo adds a new applied row with `redo_of` set to the undo row id; undo that redo row to reverse it again. See History, redo and versions for the applicability rules.

### Connection tokens

Each connection is independently token-protected. A connection with no token keeps the legacy local no-auth behavior and still works without `--token`.

- In **Connections**, each card shows `Token active` or `No token set`. **Generate token** creates a random 32-byte base64url token (43 characters) for that connection. When a token exists the button becomes **Rotate token**; **Revoke token** clears it. The state is visible through `connection-token-status-${name}` with `data-state="active"` or `"none"`.
- The generated plaintext appears once in the read-only `connection-token-value-${name}` field for that connection after Generate or Rotate. **Copy token** uses the clipboard when available and otherwise selects the field and reports the fallback; the status is `connection-token-copy-status-${name}`. The plaintext is held only in the mounted drawer's React state. Closing the drawer or reloading clears it and reopening shows only token status. It is never written to `localStorage`, renderer state, an op, a log, or a sync snapshot. A lost token cannot be recovered; rotate it and update the MCP client.
- `connection-token-generate-${name}`, `connection-token-copy-${name}`, `connection-token-revoke-${name}`, and `connection-token-help-${name}` are the other token controls. The help line mentions `--token "<your token>"` or `ENDPAPER_CONNECTION_TOKEN` as a placeholder and never includes the actual token. The existing `mcp-command-${name}` text stays the base command and also never embeds the token. All token copy has English and zh entries, and the expanded drawer fits 1024 and 1440 widths.
- Pass the token with `--token <token>`, the alias `--connection-token <token>`, or the environment variable `ENDPAPER_CONNECTION_TOKEN` (flag wins over the environment). `endpaper-mcp --help` shows the flags and environment name and masks token values. Missing `--token` or an empty flag value is a CLI error. A connection token is required on every tool call, including reads: missing or wrong tokens return an MCP `isError` beginning `Unauthorized:` with no tool data, no mutation, and no op. Unauthorized text never echoes the supplied token.
- Tokens are per connection. A token for connection A does not authorize connection B. Rotation and revocation take effect on the next call on an already running server. When no token is set, a no-token call works; an old supplied token is rejected rather than silently granted.
- Only a SHA-256 hex hash is stored, in the local `connections.token_hash` column. Token comparison is timing safe. Generated tokens are unique; an explicit API token must be 16 to 512 visible non-whitespace characters and is rejected if another connection already uses it. Policy changes keep the token; deleting a connection removes its token. Setting, rotating, revoking, and clearing tokens write no notebook op and do not change the notebook revision.
- Tokens are device-local. Sync snapshots, local named versions, JSON export, `NotebookState`, and `ConnectionRecord` never contain the plaintext or its hash. `ConnectionRecord.hasToken` is a boolean for the UI. `exportSyncSnapshot` writes only connection `name`, `policy`, and `createdAt`, as does JSON export. On `importSyncSnapshot` and version restore, the device saves its local token hashes before replacing connections and reattaches each hash to the same connection name when that name survives; incoming token-shaped fields are ignored. A connection absent from the incoming snapshot is removed together with its token. Another device must generate its own token after syncing.

Core token APIs on `Notebook`: `setConnectionToken(name, token?) -> { token, connection }` generates a random token when `token` is omitted and stores only its hash, returns the plaintext once, and rotates in place; `clearConnectionToken(name) -> ConnectionRecord` revokes; `verifyConnectionToken(name, token) -> boolean` compares timing-safely; and `authenticateConnectionToken(token) -> string | null` finds the matching connection name. Desktop IPC and preload expose `setConnectionToken(name, token?) -> { state, token }` and `clearConnectionToken(name) -> { state }`. Neither logs the token.

## Sync (v0.2 alpha)

Endpaper syncs a notebook as one encrypted snapshot per revision. The server stores opaque ciphertext and metadata. It never receives the passphrase, the derived key, or the notebook plaintext.

![Sync drawer reporting a conflict](docs/screenshots/sync-conflict.png)
![Sync drawer after an automatic field merge](docs/screenshots/sync-merged.png)
![Conflict banner raised by auto-sync](docs/screenshots/sync-conflict-banner.png)

### Run the sync server

```powershell
node packages/sync-server/dist/cli.js --port 8787 --data .\sync-data\endpaper-sync.sqlite --token "change-me"
```

The server listens on `127.0.0.1` by default. For remote devices, set `--host 0.0.0.0` behind a TLS reverse proxy and use an `https://` server URL in the app. The bearer token is optional and protects every `/v1` endpoint.

To serve HTTPS directly, pass a certificate and private key in PEM format. Both flags are required together. Use an `https://` server URL in the app.

```powershell
node packages/sync-server/dist/cli.js --host 0.0.0.0 --port 8787 --data .\sync-data\endpaper-sync.sqlite --cert .\tls\cert.pem --key .\tls\key.pem --token "change-me"
```

For more than one token, write a token file. Each key is a bearer token. A value of `"*"` allows every notebook id. An array allows only the listed notebook ids.

```json
{
  "work-laptop-token": ["work"],
  "personal-token": ["home"],
  "admin-token": "*"
}
```

```powershell
node packages/sync-server/dist/cli.js --tokens .\sync-tokens.json --data .\sync-data\endpaper-sync.sqlite
```

`--token` and `--tokens` can be used together. Unknown or missing tokens get HTTP 401. A known token without access to the requested notebook gets HTTP 403.

### Accounts and roles

Accounts are opt-in. Add `--accounts` to enable users, sessions, invitations, per-notebook roles, share links, and the management UI. The server keeps these records in the same sync SQLite file and adds the `users`, `sessions`, `notebook_members`, `invitations`, and `share_links` tables only in this mode.

```powershell
node packages/sync-server/dist/cli.js --accounts --port 8787 --data .\sync-data\endpaper-sync.sqlite
```

Open `http://127.0.0.1:8787/ui` in a browser. The root path also redirects here while accounts are on. Register or sign in, then copy the **Session token** shown in the UI into the desktop Sync drawer's **Bearer token** field. No desktop change is needed; the Sync drawer already sends that value as `Authorization: Bearer <token>`.

1. **Register and sign in.** Usernames are 2 to 40 letters, digits, dots, underscores, or hyphens, starting with a letter or digit. Passwords are at least 8 characters. Passwords use random-salted scrypt hashes compared in constant time. Session tokens and invitation codes are random values stored only as SHA-256 hashes.
2. **Claim a new notebook.** Enter a notebook id from the Sync drawer under **Claim a notebook** before its first snapshot. A claim succeeds only when the notebook has no members and no stored snapshots. The claimant becomes owner. Claiming an existing membership returns the same membership.
3. **Invite by role.** A notebook owner chooses Viewer, Editor, or Owner and creates a single-use invitation code. The server does not send email; copy the code and send it to the person out of band. Invitations expire after 7 days. The recipient signs in and enters the code under **Accept an invitation**. If the recipient is already a member, their existing role is kept and the invitation is still marked used.
4. **Roles.** Viewers can fetch metadata, revisions, and ciphertext with `GET /v1/notebooks/...`, but a viewer `PUT` gets HTTP 403. Editors can read and upload snapshots. Owners can do everything editors can, plus create invitations, change roles, and remove members. A notebook must keep at least one owner. Promoting another member to owner is the safe handoff step before an owner demotes or removes themselves.
5. **Sessions and sign-out.** Sessions last 30 days. **Sign out** in the UI revokes the current session and clears its token from this browser. Expired or revoked sessions get HTTP 401, so sign in again for a new token.
6. **Legacy tokens still work.** With `--accounts`, a global `--token` still grants full access to every notebook, and a valid `--tokens` scope still grants its configured notebook access, independent of memberships. Missing or unknown credentials get HTTP 401. A known user without membership, or a scoped token outside its notebook list, gets HTTP 403. With `--accounts` off, the open localhost and token behavior above is unchanged, and `/ui` plus `/api/...` return HTTP 404.
7. **Encryption is unchanged.** Accounts and roles only gate who can retrieve or submit ciphertext. End-to-end encryption still derives its key from the notebook passphrase and notebook id on each device. Share the passphrase out of band, never through the server or this page. The server never receives the passphrase or plaintext, and account login does not recover a lost passphrase. The UI tells users the same thing.

### Share links

Share links require `--accounts`. They are capability links, not account memberships: the recipient does not register, and anyone holding the link can use its role until it expires or is revoked. Keep the link private.

1. **Create.** In `/ui`, sign in as a notebook owner, select the notebook, choose Viewer: read-only or Editor: can edit, choose an expiry, and click **Create share link**. The default is 7 days; 1 day and Never expires are also offered. The API accepts omitted `expiresInDays` for 7 days, `null` or `0` for no expiry, or a finite number up to 365 days. Invalid roles or expiry values return 400.
2. **Copy once.** The owner UI shows the absolute link in a read-only field with **Copy link**. The create response returns `{ id, role, token, url, expiresAt }`, and `url` is `/share/<token>`. The plaintext token is shown only in that response and on the landing page. Lists keep `id`, role, timestamps, and status only; they never include the token, its hash, or a URL. A lost token cannot be recovered; revoke the link and create another.
3. **Open the landing page.** `GET /share/<token>` shows the notebook id, role, expiry, this server's URL, the share token with **Copy token**, and desktop sync setup steps. A Viewer link is read-only. An Editor link can read and upload encrypted snapshots. The page never shows notebook plaintext or the passphrase and is not a browser notebook editor.
4. **Use it in the desktop app.** Share the link, server URL, and notebook passphrase out of band. In Endpaper desktop, open **Sync**, enter the landing page's server URL and notebook id in the Sync drawer, paste the share token as the **Bearer token**, and enter the notebook passphrase. Enable sync or pull as needed. The passphrase still derives the E2EE key on the device.
5. **Scoped /v1 access.** A Viewer share token can GET notebook metadata, `latest`, and a stored revision, but PUT returns 403. An Editor share token can also PUT encrypted snapshots. A share token for a different notebook gets 403. Missing, unknown, expired, and revoked share tokens get 401. A share token is not a session: `/api/me`, share-link management, and other `/api` account routes reject it with 401. Session roles and legacy global/scoped tokens keep their existing behavior.
6. **Expiry and revocation.** `GET /api/notebooks/:id/share-links` lists every link newest first with `status` `active`, `expired`, or `revoked`. `DELETE /api/notebooks/:id/share-links/:linkId` sets `revoked_at` and returns `{ ok: true }`; repeating it returns 200 with the same timestamp. Unknown links or links from another notebook return 404. Revocation blocks `/v1` immediately. Expired and revoked landing pages return 410 with an unavailable page; an unknown token returns 404. The list and management routes are owner-only and return 401 without a session or 403 for non-owners.
7. **Storage and trust.** `share_links` exists only when accounts are enabled. Its columns are `id`, `notebook_id`, `role`, `token_hash`, `created_by`, `created_at`, `expires_at`, and `revoked_at`. Tokens come from `randomBytes` and only their SHA-256 hashes are stored. The server still stores ciphertext only. Accounts off keeps `/api` and `/share/...` at 404 and legacy behavior unchanged.

### Enable sync in the app

1. Click **Sync** in the top bar.
2. Enter the server URL, a notebook id, a passphrase of at least 8 characters, and the optional bearer token.
3. Click **Enable sync**. Auto-sync pushes the local notebook as revision 1 on the next tick, or click **Sync now** to push immediately.

### Join from a second device

1. Open a separate local notebook, on another computer or through another `ENDPAPER_NOTEBOOK` file.
2. Open **Sync** and enter the same server URL, notebook id, passphrase, and token.
3. Click **Enable sync**. The fresh notebook reports a conflict because its seed differs from the remote snapshot. The conflict appears in the Sync panel or in the banner under the top bar.
4. Click **Use all remote (replace local)** to replace the local state with the remote snapshot.

### Sync rules

- **Sync now** pushes when only the local snapshot changed, pulls when only the remote revision changed, and reports up to date when neither changed.
- When both sides changed, **Sync now** runs a three-way merge against the last synced snapshot. Edits to different fields, different blocks, and different pages merge automatically. New ops from both devices get fresh op ids when their local integer ids collide.
- When both sides changed the same field to different values, changed a row on one side while deleting it on the other, or changed older change-log rows, **Sync now** reports a conflict and changes nothing. The Sync panel shows local and remote previews; choose a side for each conflict and click **Apply chosen sides**. **Use all local (overwrite remote)** and **Use all remote (replace local)** remain whole-notebook quick fixes.
- **Auto-sync** is on by default once sync is configured. It runs the same push, pull, and merge logic on a timer and when an authenticated live revision notification arrives, while the app is open. The default timer interval is 15 seconds; set `ENDPAPER_SYNC_INTERVAL_MS` on the desktop app to change it. Both paths skip while a save is pending or you are typing in the editor, a table field, or another input. A revision notification that arrives during that wait runs when the save finishes or focus leaves.
- When auto-sync meets a conflict, a banner appears under the top bar and the Sync button shows a red dot. The banner's **Open Sync** button opens the same conflict choices. Auto-sync pauses on that conflict until you resolve it with the conflict choices or the whole-notebook quick fixes.
- The Sync panel has an **Auto-sync** checkbox to turn timer and live auto-sync off on this device. Auto-sync runs only while the desktop app is open.
- Each push sends `baseRevision`. The server returns HTTP 409 when the stored revision moved, which prevents a silent overwrite.
- A pull or push replaces the whole notebook state. Pages, blocks, entities, tags, comments, change log, connections, and pending approvals move together. Sync settings stay local.

### Encryption and trust

- Each device derives a 32-byte key locally with scrypt from the passphrase and the notebook id (`N=16384`, `r=8`, `p=1`).
- The snapshot is canonical JSON, deflated, then encrypted with AES-256-GCM using a random 96-bit IV and the notebook id as additional authenticated data.
- The server stores the envelope fields `v`, `alg`, `iv`, `tag`, `data`, plus `revision`, `deviceId`, and `updatedAt`.
- TLS with `--cert` and `--key` protects the connection. The snapshot stays encrypted end to end, so the server still cannot read it even when a reverse proxy terminates TLS.
- The local SQLite file is not encrypted. The `sync_state` table in that file stores the server URL, notebook id, derived key, optional token, and base revisions. Protect the local file as you would protect its plaintext.
- The passphrase itself is never stored or sent.

### Comments

A comment is `{ id, pageId, author, body, createdAt }`. `id` is a random UUID, `pageId` names an existing page, `author` defaults to `You`, `body` is trimmed plain text from 1 to 2000 characters, and `createdAt` is an ISO timestamp. `Notebook.listComments(pageId?)` lists all comments or one page's comments. `Notebook.addComment(pageId, body, author = 'You')` rejects a missing page or empty or overlong text and writes one `add_comment` op whose target id is the page. **Undo this** in History removes that comment only. Comments are flat and page-level: there is no edit, delete, reply, or resolve action.

Comments live in the notebook `comments` table, `NotebookState.comments`, `exportSyncSnapshot().comments` (canonical order by id), and the JSON export `comments` array. A snapshot without `comments` imports as `[]`. Three-way merge unions comments by id and reports a conflict when the same id has different content. Markdown export omits comments. Deleting a page keeps its comments under the page id, so undo or a trash restore shows them again. Comments arrive on another device inside the existing encrypted snapshot; the server never sees their text.

### Live revision notifications

`GET /v1/notebooks/:id/events` is an authenticated Server-Sent Events stream that uses the same auth as every other `/v1` route: legacy global and scoped tokens, account session membership, or an active share token. Viewers and Viewer share links may subscribe. Editor and Owner sessions, Editor share links, and allowed legacy tokens keep their normal PUT permission. Missing or unknown credentials return 401, a known user without membership or a token scoped elsewhere returns 403, and non-GET requests return 405.

A GET sends `Content-Type: text/event-stream`, cache and connection headers, an initial `event: revision` frame with the current revision, a new frame after every successful PUT, and periodic `: keepalive` comment lines. Every data line is only `{"revision":<n>}`. No envelope, notebook id, token, comment, or other notebook plaintext is in the stream. Disconnecting removes the heartbeat timer, and closing the server ends open streams and cancels their timers.

The desktop main process runs `watchSyncRevisions` from core. It sends the token from local sync state, parses the SSE frames with `SseParser`, reconnects with exponential backoff after network errors or a closed stream, and stops retrying on 401 or 403. The renderer API is `window.endpaper.startSyncWatch(target?)`, `stopSyncWatch()`, `onSyncRevision(callback)`, and `onSyncWatchStatus(callback)`; both `on*` calls return an unsubscribe function. `startSyncWatch` without arguments uses the stored sync target, and `{ serverUrl, notebookId, token }` is accepted for tests. The app starts the watcher when sync is configured and Auto-sync is on, restarts it when the config changes, and stops it on disable, logout, Auto-sync off, window close, or app quit.

A revision event runs the same auto-sync callback as the timer. It does not overwrite editor text: when the editor or an input has focus, a save is pending, or the conflict banner is showing, the pending notification waits. It resumes on focus loss or after the save completes. Same-field edit conflicts are shown in the conflict banner and the Sync panel's guided choices until you resolve them.

### Server snapshot pruning

The server keeps one encrypted snapshot per revision, so a long-lived notebook accumulates old ciphertext. A notebook owner can delete old snapshots without changing the latest revision. In the Sync drawer, **Server snapshot history** has a **Keep newest revisions** input (default 5) and a **Prune old snapshots** button. `keep` counts the newest revisions that stay, including the latest: `keep: 2` on revisions 1 through 5 leaves revisions 4 and 5 and removes 1, 2, and 3. The value must be an integer from 1 to 1000; any other value returns HTTP 400 and deletes nothing. Pruning a notebook with no snapshots returns 404. Pruning is irreversible.

```text
POST /v1/notebooks/:id/prune
{ "keep": 2 }

{ "ok": true, "kept": 2, "pruned": 3, "latestRevision": 5,
  "oldestKeptRevision": 4, "prunedRevisions": [1, 2, 3] }
```

The server deletes the older rows in one SQL transaction. The latest revision is always kept, the newest `keep` revisions stay readable by `GET /v1/notebooks/:id/revisions/:revision`, and pruned revisions return 404. `GET latest`, `GET events`, and later `PUT`s keep working. Pruning never changes the local notebook, its `op_log`, its sync settings, or its local base snapshot.

Prune uses the existing `/v1` authentication. With `--accounts`, only a notebook owner may prune; editors, viewers, and active Viewer or Editor share tokens get HTTP 403. Legacy global tokens and scoped tokens with access to the notebook keep their admin-compatible behavior, and missing or unknown credentials get 401. With accounts off, the legacy localhost and token behavior is unchanged.

The drawer uses `prune-keep-input`, `prune-history-button`, `prune-status`, and `prune-error`. An editor or viewer session sees the server's 403 message in `prune-error`. The core API is `Notebook.pruneRemoteRevisions(keep)` (also exported as `pruneRemoteRevisions(notebook, keep)`), returning `PruneRevisionsResult`; IPC and preload expose `window.endpaper.pruneSyncRevisions(keep)`, which returns `{ ok, result }`.

If the last synced revision has been pruned, a device that still stores its local `baseSnapshot` can still run directed merges. A device without that stored base cannot merge fields safely: `syncNow` returns the existing "local edits and remote revision ... both exist" conflict with one `other` detail (`id: 'missing-base'`, choices `local` and `remote`) instead of crashing. Choosing `local` force-pushes the whole local notebook; choosing `remote` pulls the whole remote notebook. **Use all local** and **Use all remote** remain available in every conflict.

### Guided conflict resolution

When both sides changed, **Sync now** runs the three-way merge against the last synced snapshot. Different fields, blocks, and pages merge automatically. If a merge cannot finish, the result has `action: 'conflict'` and nothing is imported, pushed, or recorded as the new base. `SyncResult.conflict` carries `{ localRevision, remoteRevision, summary, details }`. Each `MergeConflictDetail` is `{ id, kind, summary, label?, field?, localValue?, remoteValue?, localExists?, remoteExists?, choices }`, and `kind` is `same-field`, `delete-vs-edit`, `older-op-log`, or `other`.

The Sync drawer lists each pending conflict with a readable kind label, the affected item and field, local and remote previews, and a Local or Remote radio. The conflict survives opening the drawer from the banner and auto-sync stays paused. The test ids are `conflict-item-${index}` (with `data-kind` and `data-conflict-id`), `conflict-kind-${index}`, `conflict-local-${index}`, `conflict-remote-${index}`, `conflict-local-preview-${index}`, `conflict-remote-preview-${index}`, `conflict-apply`, `conflict-loading`, and `conflict-error`.

- **Same field.** The chosen side's value wins for that field, and every other non-conflicting change from both sides is kept. This covers entity fields, tag fields such as icon, page, block and connection fields, and comment bodies. An item added on both sides with different data is `other` and offers an item-level Local or Remote choice.
- **Delete versus edit.** Choosing Local keeps local's existence and value for that item; choosing Remote keeps remote's. If the chosen side deleted the item, it stays deleted. `localExists`, `remoteExists`, `localValue`, and `remoteValue` describe both sides. This covers blocks, pages, tags, entities, connections, and comments.
- **Older change log.** When older `op_log` rows were changed or ids collide, the chosen side's whole history wins. Newer ops from the other side may be lost, though its non-history content changes still merge. The UI shows that warning. A normal merge still renumbers colliding new op ids.
- **Other.** Both-added items offer Local or Remote. Conflicts with no safe side choice, such as a malformed comment or a notebook id mismatch, show guidance with `choices: []` and require a whole-notebook action.

`mergeSnapshots(base, local, remote, { resolutions })` accepts `resolutions: Record<conflictId, 'local' | 'remote'>`. On failure it still returns `{ ok: false, conflicts, details }`, with only the conflicts that remain unresolved. A missing, invalid, or non-offered choice leaves its detail unresolved, so resolution is all-or-nothing and no state changes. On success the merged snapshot is returned, then `syncNow(notebook, { resolutions })` pushes it at the latest server revision, imports it, and saves the new base. `window.endpaper.syncNow({ resolutions })` reaches the same path through IPC and preload.

The existing `sync-force-push` and `sync-force-pull` buttons are labelled **Use all local (overwrite remote)** and **Use all remote (replace local)**. They remain whole-notebook quick fixes: they replace the whole notebook rather than picking a side per conflict.

### Server API

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness check. No token required. |
| `GET /v1/notebooks/:id` | Latest revision metadata, or revision 0 when empty. |
| `GET /v1/notebooks/:id/latest` | Latest revision metadata plus encrypted envelope. |
| `GET /v1/notebooks/:id/revisions/:revision` | Metadata plus the encrypted envelope for one stored revision. |
| `PUT /v1/notebooks/:id` | Store a new encrypted revision. Body: `baseRevision`, `deviceId`, `envelope`, optional `force`. Returns 409 on a stale `baseRevision`. |
| `GET /v1/notebooks/:id/events` | Authenticated Server-Sent Events stream. Sends `event: revision` frames whose data is only `{"revision":<n>}`, plus `: keepalive` comments. Viewers and Viewer share links may listen; non-GET returns 405. |
| `POST /v1/notebooks/:id/prune` | Delete old encrypted revisions. Body: `{ keep }`, an integer from 1 to 1000 counting the newest revisions to keep, including the latest. Returns `{ ok, kept, pruned, latestRevision, oldestKeptRevision, prunedRevisions }`. Accounts mode: notebook owner only; legacy tokens with access keep their admin behavior. |

With `--accounts`, the same origin also serves `/ui` and this JSON API:

| Endpoint | Purpose |
|---|---|
| `POST /api/register` | Create a user from `{ username, password }`. Returns 201 with `{ user, token, expiresAt }`; duplicate usernames return 409. |
| `POST /api/login` | Sign in with `{ username, password }`. Returns 200 with the same shape; wrong credentials return 401. |
| `POST /api/logout` | Revoke the bearer session token. Returns `{ ok: true }`. |
| `GET /api/me` | Return the signed-in `{ user, memberships }`; invalid sessions return 401. |
| `POST /api/notebooks/:id/claim` | Make the session user owner when the notebook has no members and no snapshots. Returns the membership, 201 when created or 200 when already a member; conflicts return 409. |
| `GET /api/notebooks/:id/members` | Return `{ members, invitations }` for any member. Members are `{ userId, username, role, createdAt }`; pending invitations omit codes and hashes. |
| `POST /api/notebooks/:id/invitations` | Owner only. Body `{ role }` with `owner`, `editor`, or `viewer`. Returns 201 with the one-time plaintext `{ id, code, role, expiresAt }`. |
| `POST /api/invitations/:code/accept` | Add the invitation role, or keep an existing member's role, and mark the code used. Unknown codes return 404, used codes 409, expired codes 410. |
| `PATCH /api/notebooks/:id/members/:userId` | Owner only. Body `{ role }`. Returns the updated membership. Demoting the last owner returns 409. |
| `DELETE /api/notebooks/:id/members/:userId` | Owner only. Removes the member. Removing the last owner returns 409. |
| `POST /api/notebooks/:id/share-links` | Owner only. Body `{ role, expiresInDays? }` with `viewer` or `editor`. Returns 201 with `{ id, role, token, url, expiresAt }`; the plaintext token is returned once and `url` is `/share/<token>`. |
| `GET /api/notebooks/:id/share-links` | Owner only. Returns `{ links }` newest first. Each summary has `{ id, role, createdAt, expiresAt, revokedAt, status }` and no token, hash, or URL. |
| `DELETE /api/notebooks/:id/share-links/:linkId` | Owner only. Revokes the link and returns `{ ok: true }`. Repeating it is idempotent; unknown or wrong-notebook links return 404. |
| `GET /share/:token` | Public landing page in accounts mode. Active links return 200; unknown, expired, and revoked links return 404, 410, and 410. Shows only link metadata, the link token, and desktop sync setup instructions. |

## Web and mobile (PWA)

The sync server always serves a read-only browser reader at `/app` (and `/app/`), with `--accounts` and without it. The app shell needs no auth; the page asks for credentials and calls the authenticated `/v1` routes. Open `http://<sync-server>:<port>/app/` on a desktop or phone browser.

1. **Unlock.** Enter the notebook id, an access token, and the notebook passphrase. The access token can be an account session token, an active Viewer or Editor share token, or a legacy `--token` or `--tokens` value. It is optional on an open local server. The server origin is shown in a read-only field. The token stays in the page's memory. The passphrase is used only to derive the key in the browser, is never put in a URL, and is never written to local storage. Clear errors cover HTTP 401, 403 and 404, a missing snapshot, an invalid envelope, and a wrong passphrase or notebook id.
2. **Decrypt in the browser.** The page fetches `GET /v1/notebooks/:id/latest` with the bearer token. It derives the same 32-byte scrypt key as the desktop app from the passphrase and `endpaper-sync:<notebookId>` (`N=16384`, `r=8`, `p=1`), decrypts the AES-256-GCM envelope with the notebook id as additional authenticated data, appends the tag to the ciphertext for WebCrypto, inflates the deflated JSON snapshot, and parses it. The sync server never receives the passphrase, derived key, or plaintext.
3. **Read.** The reader shows the nested page list, the current page title, and blocks for paragraphs, headings, bullets, tasks with their checked state, quotes, code, dividers, inline view summaries, and attachment names with sizes. Page comments are shown read-only. The Data tab groups entities by tag; entity cards show the stored field values, including relation names, dates, numbers, ratings and checkboxes, and derive formula and rollup values from the stored schema and fields in the browser. Search covers page titles, block text, entity names, and field values. Refresh fetches and decrypts the latest revision; Lock wipes the key and snapshot from memory and returns to the unlock screen.
4. **Install as a PWA.** `/app/` links `manifest.webmanifest` (`display: standalone`, `start_url` and scope `/app/`, theme and background colors, SVG icon) and registers `/app/sw.js` with scope `/app/`. Over HTTPS or `http://localhost`/`127.0.0.1`, browsers can install it on desktop or a phone. The service worker caches only the app shell and static assets for an offline shell. It never handles or caches `/v1` responses and never stores decrypted notebook data. Without a secure context or service worker support, unlocking still works.
5. **Layout and copy.** The page is responsive with a stacked, collapsible Pages drawer on phones and a two-column reader on desktop. It is tested at 390x844 and 1440x1024 without page-level horizontal overflow, with touch-sized controls. All `/app` copy is plain English and is not localized. Inputs have labels, focus is visible, and errors are announced with `role="alert"`.

Limits: the web client is read-only. There is no web editing, comment posting, page creation, import, export, or other write. There is no native iOS or Android package. There is no offline notebook data cache; only the app shell is cached. The passphrase is shared out of band and cannot be recovered from the server. The reader does not include the desktop table, board, calendar, gallery, history, or trash views.

The web client routes are `GET /app` and `GET /app/` (HTML shell), plus `/app/app.js`, `/app/app.css`, `/app/manifest.webmanifest`, `/app/sw.js`, and `/app/icon.svg`. HTML, script, style and service worker responses use `Cache-Control: no-store`; the manifest and icon are cacheable. The HTML shell sends a strict same-origin Content Security Policy with no inline scripts or styles, and no external fonts, scripts, or network requests are used. Unknown `/app/...` paths return 404 and non-GET methods return 405. Existing `/ui`, `/share`, `/api` and `/v1` routes are unchanged.

## Data file

Every notebook is one SQLite file in WAL mode. Open it with any SQLite tool. The `readme` table describes every table in plain text.

| Table | Contents |
|---|---|
| `blocks` | Pages (`kind = 'page'`, `parent_id` is null) and all content blocks. `parent_id` builds the outline tree. `page_parent_id` nests pages under other pages. `position` orders siblings. |
| `tags` | Tag names, their icon and color palette values, and `schema_json`, a JSON array of typed field definitions. |
| `entities` | One row per tagged block. `id` equals the block id. `fields_json` stores source field values; formula and rollup values are derived on read. |
| `op_log` | Append-only change log for people and agents. Columns include `actor_kind`, `actor_name`, `action`, `field`, `old_value`, `new_value`, `status`, `batch_id`, `revert_of`, `reverted_by`, and `redo_of`. `restore_version` rows store the complete content before and after a restore. |
| `connections` | Agent connection names and write policies (`approval` or `direct`). `token_hash` is a nullable, locally stored SHA-256 hash of the connection's MCP token. It never syncs or exports. |
| `comments` | Page-level comments: `id`, `page_id` (the owning page's block id), `author`, `body`, and `created_at`. Comments sync inside the encrypted snapshot. |
| `sync_state` | Local-only sync settings (server URL, notebook id, optional token, derived key, base remote revision, last local snapshot hash), the local-only page trash under `trash.pages`, and local-only named versions and restore points under `versions`. Never included in sync snapshots. |
| `readme` | One row per table with a short description. |

Click **Export MD + JSON** to write both formats under `Exports/` next to the notebook file. Markdown keeps page headings, indentation, tasks, tags, field values, and readable `@Label` mention text. An inline query block exports to Markdown as a readable summary line (tag, filter, sort, limit), not a computed result table. An attachment block exports as an `Attachment: name` line with no base64, while JSON keeps the whole stored block. Mention tokens are stored in block text as `@[page:<pageId>]` and `@[entity:<entityId>]`; labels are not stored, so Markdown resolves them from the current names while JSON and sync snapshots keep the tokens. Text links are stored in the same block text as Markdown `[label](url)`, with brackets escaped in the label and only absolute http/https URLs accepted. Code and quote blocks keep their text in `blocks.text` with a null tag; code and quote may contain newlines, and divider blocks store empty text. Markdown writes code as a fenced block whose fence is longer than any backtick run inside it, writes `> ` before each quote line, writes `---` for a divider, and leaves the Markdown link form in place. JSON and sync snapshots keep the stored blocks and kinds. JSON includes tags, pages, blocks, entities, comments, the change log, and connections as name, policy, and createdAt only; it omits connection tokens and their hashes. Markdown export omits comments.

## How it is put together

```text
endpaper/
  packages/core/      TypeScript data layer on node:sqlite
  packages/mcp/       stdio MCP server and CLI
  packages/sync-server/  Self-hosted encrypted snapshot server and CLI
  apps/desktop/       Electron main, preload, and React + TipTap renderer
  docs/screenshots/   Selected screenshots from the E2E run
```

- `packages/core` owns the schema, validation, change log, undo, approvals, connections, and exports. All writes go through one `Notebook` instance API.
- `packages/core/src/mentions.ts` is the browser-safe mention module, exported from `@endpaper/core` and `@endpaper/core/mentions`. It owns `parseMentions`, `mentionToken`, `splitMentions`, label rendering, and the `MentionRef` and `PageLinks` shapes. `Notebook.getPageLinks` derives links and backlinks from block text without writing.
- `packages/core/src/computed.ts` is the browser-safe computed module, exported from `@endpaper/core` and `@endpaper/core/computed`. It owns `validateFormulaSyntax`, `evaluateFormula`, and `deriveComputedFields`. Formula and rollup values are derived on read from one entity map and are never stored in `fields_json` or sync snapshots.
- `packages/core/src/import.ts` is the browser-safe import module, exported from `@endpaper/core`. It owns CSV tokenizing, typed cell parsing, Markdown suffix and field-summary parsing, and Markdown draft parsing. `Notebook.importCsv` and `Notebook.importMarkdown` own the op-logged writes.
- `packages/core/src/attachments.ts` is the browser-safe attachment module, exported from `@endpaper/core` and `@endpaper/core/attachments`. It owns the `AttachmentSpec` shape, `parseAttachment`, `attachmentText`, `attachmentByteLength`, `isImageAttachment`, and the 5 MB cap. The desktop main process writes the temporary copy used by **Open**.
- `packages/core/src/links.ts` is the browser-safe text link module, exported from `@endpaper/core` and `@endpaper/core/links`. It owns `isHttpLinkUrl`, `normalizeLinkUrl`, `cleanLinkLabel`, `linkMarkdown`, `splitLinks`, and `parseLinks`. The editor's `link` mark serializes to the same Markdown form the parser reads back. Clicking a link calls `window.endpaper.openLink`; the main process validates the URL again and calls the system browser. `ENDPAPER_DISABLE_EXTERNAL_OPEN=1` skips that operating system call in tests.
- `packages/core/src/sync.ts` owns key derivation, snapshot encryption, local sync state, conflict detection, and push and pull calls.
- `packages/core/src/sync-watch.ts` is exported from `@endpaper/core`. It owns `SseParser` for incremental Server-Sent Events frames and `watchSyncRevisions`, which opens `/v1/notebooks/:id/events` with a bearer token, reports revision numbers, reconnects with exponential backoff, and stops on 401 or 403. It only notifies; all snapshot content still travels through encrypted GET and PUT calls.
- `apps/desktop/src/main` opens one `Notebook`, registers IPC handlers, and creates the window. The preload script exposes a typed `window.endpaper` API through `contextBridge`.
- `apps/desktop/src/renderer` is React. The editor is TipTap with one custom top-level `block` node. Depth values stay in the editor, and `savePage` turns the flat block list into `parent_id` and `position` rows.
- `packages/mcp` wraps the same `Notebook` API in a stdio MCP server. It writes logs to stderr only, so stdout stays clean for the protocol.
- `packages/sync-server` stores encrypted snapshot revisions in SQLite and enforces optimistic concurrency, the optional bearer token, or opt-in accounts and roles. `packages/sync-server/src/accounts.ts` owns the account store and `ui.ts` owns the self-contained `/ui` page. packages/sync-server/web/ holds the /app HTML shell, CSS, manifest, SVG icon, and service worker. packages/sync-server/src/web/app.ts is the browser UI, src/web/crypto.ts derives the scrypt key and decrypts with WebCrypto and DecompressionStream, and scripts/build-web.mjs bundles the browser entry with esbuild into dist/web. src/web-app.ts serves those files in both accounts and legacy modes.

## Tests

```powershell
pnpm test          # core, MCP, and sync unit/integration tests
pnpm test:e2e      # builds everything, drives Electron, the stdio MCP server, and a real sync server
pnpm verify        # runs both
pnpm typecheck     # tsc for core, MCP, sync-server, and desktop
pnpm package:win   # builds the Windows x64 installer under apps/desktop/release
pnpm smoke:packaged  # starts the unpacked packaged app and its bundled MCP wrapper
pnpm package:mac     # macOS dmg + zip for x64 and arm64 on a Mac or CI runner
pnpm package:linux   # Linux AppImage + deb for x64 on Linux or CI
pnpm package:linux:dir # unpacked Linux directory
pnpm dist:check      # validates icons, builder targets, signing settings and release workflow
pnpm verify:signing -- --platform win --require-signing  # signing credential preflight
pnpm verify:installer # clean Windows installer, installed smoke and uninstall
```

On 2026-12-28, `pnpm test` passed 289 tests: 188 core, 16 MCP, 69 sync, and 16 desktop release/update tests. `pnpm test:e2e` passed 36 checks with zero unexpected console errors. The accounts check intentionally receives one last-owner HTTP 409 that the browser logs as an expected network console entry, the sharing check intentionally loads a revoked landing page whose HTTP 410 is logged as another expected network console entry, and the web check intentionally sends one request without a token whose HTTP 401 is logged as a third expected network console entry; the harness records all three separately. The E2E script covers these points:

1. The app boots offline from one local SQLite file and the `readme` table lists all eight tables.
2. The language selector switches the interface to Simplified Chinese and back to English. The choice is stored in `localStorage`, `document.documentElement.lang` follows it, and notebook data stays unchanged.
3. **Global search** finds an entity by its text and by a field value, opens its page and scrolls its block into view. A page-title hit opens that page, a block hit scrolls its block into view, a nonsense query shows no results, and Escape, clearing the input, arrow keys, and Enter work.
4. **Inline views** insert at the end of the page and show all `#book` entities. Editing the block's filter to `Tolkien` narrows it to The Hobbit. Changing the author through the field dialog makes the result empty, and restoring the author brings the row back. Remove deletes the block and leaves the page on its prior blocks. The open form fits at 1440 and 1024 widths, and Markdown export writes the query summary.
5. **Enter** adds a block, **Tab** indents it, the saved row stores the new parent, and the fold arrow hides and restores the child.
6. Typing `Dune #book` creates a `#book` entity with default fields.
7. Editing `Status` in the chip dialog updates the table. Editing `Status` in the table updates the document chip.
8. A task tag pill opens the `#task` table and board with the expected counts. The `#book` table filters, sorts with `aria-sort`, and restores all rows. The board groups by `Status` and filters cards.
9. A new page accepts text, renames from the sidebar, deletes with confirmation, and returns with its block content after **Undo this** in History.
10. A new `#idea` entity opens its table. **Tag settings** adds a choice field and a number field, existing entities get defaults, the table edits the new field, and the document chip shows the change.
11. **Tag management** renames `#idea` through Tag settings. Empty and duplicate names show the core errors in the dialog. After the successful rename, the sidebar, tags table, `blocks.tag`, `entities.tag`, and saved-view records use the new name, the old name is gone, and fields and values survive in the table and document chip. Icon and color selections persist in the database across a reload and visibly change the table and board headers, sidebar tag, and document chip; the dialog fits at 1024. Deleting the tag through the confirmation keeps the block text untagged, removes entity rows and saved views, closes settings, and falls back to the first remaining tag. History undo restores the tag, fields, appearance, block tags, entity rows, and table. Undo rows still cannot themselves be undone, so the restored tag stays for the later checks.
12. A connection added through the UI defaults to approval. The MCP server reads entities. A queued agent change waits in History, then applies after **Approve**.
13. A direct connection applies an agent change at once. History shows the agent name, **Undo this** restores the old value, and an agent-created entity appears in the document.
14. Export writes Markdown and JSON files under `Exports/` with the expected blocks and entities.
15. Auto-sync pushes an encrypted snapshot to a real server without a manual click. A second device pulls it, edits an entity, and pushes the edit. The app pulls that edit. Concurrent edits to different fields auto-merge, including colliding op ids. Concurrent edits to the same field report a conflict that **Use all remote** resolves. Auto-sync pulls a later device edit and raises a conflict banner for a same-field clash; **Open Sync** plus **Use all remote** clears it. The server payload contains no notebook plaintext.
16. **Saved views** keep separate Table and Board filters, sorts, and columns for one tag. Both views and their settings survive reloads, deleted views stay gone after another reload, and bad stored records or JSON do not crash the views.
17. **Mentions and backlinks** create a temporary page, type `@` queries, and insert Reading list and The Hobbit with ArrowDown, ArrowUp, and Enter. The pills render from stored tokens; outgoing links and a target page's backlink appear; clicking the backlink returns to the highlighted source block, and the entity mention opens its owner with the entity block revealed. The mentions survive a reload, the menu and links panel stay within 1024 and 1440 widths, and deleting the temporary page restores the page list, blocks, and entities.
18. **Attachments** insert a tiny PNG from the attach input, assert the stored attachment JSON and the inline image preview, and rename the file through the card. A unique text file shows its name and size, **Open** writes a temp file with the original bytes, the cards fit 1024 and 1440 widths, and removing both attachments restores the page-today block data.
19. **Page hierarchy and trash** create three temporary pages, nest two under the first through the parent selects, assert sidebar depths and `pageId` parent state in the database, move a child down and up, nest a child at depth two, check that cycle choices are absent, and move a page to the top level and back. The hierarchy and sibling order survive a reload, and the parent select stays inside the sidebar at 1024 and 1440 widths. Deleting a nested page shows it in Trash with an updated count; History undo restores it and removes the trash entry. A second delete and **Restore** brings back its content under its parent; a third delete plus **Delete forever** removes it from trash. Deleting a page with children shows the core error toast and leaves the page intact. Temporary pages are purged and the original page list, order, and page-today blocks are restored.
20. **Editor breadth** (criterion 2b, run after item 5) creates a temporary page and types `> `, a triple-backtick prefix followed by a space, and `---` to make a quote, code, and divider. It checks the saved kinds and null tags, the quote style, the monospace code text, the persisted Shift+Enter newline, and that the divider has no editable raw text. It then inserts a page mention, opens the `insert-link` form, rejects a javascript URL, inserts an http link, and asserts the anchor's label, href, target, and rel. The DB block text keeps `[Endpaper docs](https://example.com/docs)` next to `@[page:page-reading]`; typing after the link and reloading keep the Markdown form and its anchor. The open form and new blocks fit 1024 and 1440 widths, and clicking the link does not navigate the app window.
21. **Block selection and drag reorder** (criterion 2c) adds a paragraph and an inline view, checks them through gutter checkboxes, asserts the `block-selection-bar` count, clears the selection, selects both again, and uses **Delete selected** to remove both in one save. It then builds a parent with a depth-one child and uses synthetic HTML5 drag events on the `drag-handle-*` elements: the parent and its subtree move before the quote with a visible `is-drop-before` indicator; a drop inside its own subtree is rejected; the child then moves after the code block with an `is-drop-after` indicator and becomes depth zero. The saved block order, depths, code newline, and link survive a reload. The temporary page and its trash entry are purged, and the page list, page-today blocks, entities, and trash return to their prior baseline.
22. **Block metadata** (criterion 4b, run after tag management) opens the field dialog for the seeded "Return the library books" task and changes its tag to `#spark`. The block and entity tags become `spark`, the compatible `status` value `Done` survives, `due` is dropped, and the missing `effort` field takes its default `0`. The document chip, spark table, and spark board show the move. History undo restores `#task` with the original `status` `Done` and `due` `Thu, Oct 22` in the database, document, task table, and spark board. The retag op stores old and new `{ tag, fields }` payloads.
23. **Relation fields** (criterion 4c, run after block metadata) adds a temporary `Next task` relation field on `#book` targeting `#task` through **Tag settings**. Saving without a target tag shows the error; existing entities get the empty default. Setting The Hobbit's relation through the field dialog stores the `task-library` entity id. The document chip, table link, and board card link show `Return the library books` and open the target entity's field dialog; the table filter matches the rendered name. After a reload, deleting `#task` keeps the stored id and shows `Missing entity`, and saving the field dialog keeps it; undo restores the link. Choosing **None** clears it, and removing the temporary field restores the `#book` schema and entity fields for the later checks.
24. **Formula and rollup fields** (criterion 4d, run after relation fields) adds a temporary `Double rating` formula on `#book` with `rating * 2` through **Tag settings**. Required and syntax errors are localized, existing rows show derived values, the computed cell is read-only and sorts numerically, and changing The Hobbit's rating in the table updates the formula in the table, document chip, and field dialog without writing it to `fields_json`. The formula and rating survive a reload. It then adds a temporary `#task` relation to `#book` plus `Book rating` (Average) and `Book count` rollups. The target field selector lists only numeric, rating, and computed fields of `#book`; the dialog fits at 1024 and 1440 widths. Unlinked tasks show `—` and count `0`; linking a task to The Hobbit shows the target rating and count `1`. Changing the target rating updates the formula and task rollup, the task chip opens the owning read-only field dialog, and clearing the relation returns `—` and `0`. Removing the rollup, relation, and formula fields and restoring the original rating leaves the `#book` and `#task` schemas and entity fields equal to the baseline.
25. **Date fields and calendar** (criterion 4e, run after computed fields) adds a temporary `Published` `date` field to `#book` through **Tag settings**. Existing rows get `''`; the table edits The Hobbit's date as `input[type=date]` to `2026-10-22`, and the raw `fields_json` keeps that text. **Calendar** opens on `October 2026`, places `The Hobbit` only in `calendar-day-2026-10-22`, and opens its field dialog from the chip, which also contains an `input[type=date]`. An undated entity is listed in `calendar-undated` and opens its dialog. Next month has no Hobbit chip; previous month brings it back. The view fits at 1024 and 1440 widths, and the date field and value survive a reload.
26. **Gallery** (criterion 4f, run after the calendar step) renders all `#book` cards with The Hobbit's author, date, status, and tag appearance, and every schema field. The filter is case-insensitive for `tolkien` and `2026-10-22`, narrows to The Hobbit, and a nonsense filter shows `gallery-empty`. Clicking the card and pressing Enter on it both open the field dialog with its date input. The gallery fits at 1024 and 1440 widths, all cards return after reload, and the filter resets because gallery state is local. Cleanup clears the date, removes the date field through **Tag settings**, confirms the `#book` schema and entity fields equal their pre-step baseline, and returns to page-today in document view.
27. **Import** (criterion 4g, run after the gallery step) opens the **Import** dialog and checks it fits at 1024 and 1440 widths. A CSV buffer for `#book` with two valid rows and one row with an invalid choice and rating reports `data-imported="2"`, one skipped row numbered `Row 4`, and a warning for the unknown column. The new page holds two typed `#book` entity blocks with the expected author, status, rating numbers, raw `fields_json`, and `create_page`, `create_block`, and `update_field` rows in `op_log`; the invalid row creates no block or entity. A Markdown buffer then creates a new page with a heading, paragraph, bullet, done task, typed `#book` and `#task` entities, and a malformed entity line reported as `Line 13`. The typed chips and block classes render in the document. Both imported pages are deleted through the UI, their trash entries are purged, and the page list and order, page-today blocks, entities, tag schemas, and trash baseline return to their prior values before page-today is reopened in document view.
28. **Bulk editing** (criterion 4h, run after the import step) opens the `#book` table and checks the header select-all and row checkboxes against the filtered rows. Two selected rows show `bulk-count`, the selection bar fits 1024 and 1440 widths, and one **Apply to selected** status change writes only those two rows with exactly one `bulk_update_field` op and a readable History row; one **Undo this** restores both old statuses. Retagging the two rows to `#spark` keeps only the values the spark schema accepts, writes one `bulk_set_tag` op, removes the rows from the `#book` table, and one History undo restores both old tags and exact field maps. Deleting the two rows also removes the Hobbit's child block, shows one `bulk_delete_entities` op, removes the blocks from the document, and one History undo restores both entities, their fields, and the child. The step finishes with six new ops (three actions and three inverse rows) and asserts that pages, page-today blocks, entities, tags, and trash match the pre-step baseline before leaving page-today open in document view.
29. **Accounts and roles** (P2-01) starts a sync server with `--accounts`, opens its `/ui` page in a real Electron child window, and drives the UI through test ids. User A registers, claims a fresh notebook, creates a Viewer invitation code with the copy control, and signs out. User B registers, accepts the code, and sees A as Owner and B as Viewer. The UI fits 1024 and 1440 widths without horizontal overflow or controls outside the viewport. API and SQLite assertions show A is Owner, B becomes Editor through the UI, the viewer can GET metadata and cannot PUT, the editor can upload and read a real encrypted envelope, and the last-owner demote fails in the UI with 409 and leaves A as Owner. The owner then removes the editor through the UI and that former member's `/v1` access returns 403. Session tokens work in `/v1`, at-rest password, session, and invitation values are hashes, and the child window and server are closed.
30. **Share links** (P2-02) starts a sync server with `--accounts` and opens its `/ui` page in a real Electron child window. The owner registers, claims a fresh notebook, uploads a real encrypted snapshot, and creates a Viewer link through the form with the default 7-day expiry. The link is copied through the copy control or its select fallback, the list shows Viewer active, and the owner share panel fits 1024 and 1440 widths. A second real Electron child window opens the link and shows Viewer: read-only, the notebook id, server URL, expiry, share token, and desktop setup instructions, without the passphrase or notebook plaintext. The Viewer token reads metadata and the latest real encrypted envelope from `/v1`, gets 403 on PUT, and gets 401 from `/api/me`. Creating an Editor link through the same UI refreshes the list to two links; its token uploads an encrypted revision and reads it back, and the panel still fits both widths. SQLite `share_links` rows contain the SHA-256 hashes of both tokens and no plaintext token; the API list exposes both roles and no token fields. Revoking the Editor link through the UI changes its row to revoked, hides its Revoke button, makes the old token return 401 while the Viewer link still reads the new revision, and shows the revoked landing page as 410/unavailable. The child windows and server are closed.
31. **Comments and live collaboration** (P2-03) starts a sync server with `--accounts`, registers two users through the API, makes user A the owner, and invites user B as an editor. The main Electron app is configured from the Sync drawer with A's session token and pushes revision 1. Device B is a second `Notebook` with the same notebook id and passphrase, configured with B's editor token, and pulls revision 1. The app's timer is raised to 60 seconds and the window reloaded, so the timer cannot mask the live path. B changes The Hobbit's author and adds a comment, then syncs. Without clicking Sync now, the Electron app shows B's comment, author, time, and field value; the renderer's `onSyncRevision` listener sees revision 2 and a listener that already unsubscribed stays silent. A adds a comment through the comments panel and pushes it with Sync now; B pulls and sees it. The comments panel and toggle fit 1024 and 1440 widths, and its Chinese copy is checked before returning to English. A then adds and saves a block while leaving the editor focused, and B pushes another comment. The watcher receives that revision, but the focused editor keeps its text and the new comment stays hidden until focus leaves. On blur the normal auto-merge pulls the comment, keeps A's block, and pushes revision 5; B pulls and sees both. The raw SSE stream and every data line contain only revision numbers, never the distinctive comment or field text, envelope fields, or tokens. The server SQLite file plus WAL and SHM bytes contain none of the distinctive plaintext. Cleanup stops the watcher, disables sync, restores the timer, reloads, closes device B, and kills the server.

32. **Web reader and PWA** (P2-04) starts a sync server with `--accounts`, registers an owner, claims a notebook, and seeds a temporary `Notebook` with a page that has a heading, paragraph, nested bullet, tagged entity, done task, quote, code, divider, inline view, attachment, and a comment, plus a real encrypted snapshot and a Viewer share link. A real Electron child window loads `/app/` at 390x844. It checks the manifest link, viewport meta, standalone manifest, the read-only notice, phone layout with no horizontal overflow, touch-sized controls, and the service worker shell cache. An empty token shows a clear HTTP 401 error. A wrong passphrase shows `web-error` and leaves all notebook content hidden. The Viewer share token and passphrase unlock the page. The reader shows the page title and every block kind, checked read-only task state, the attachment file name and size, the comment, nested depth, entity field values, the entity card in the Data tab, a field-value search hit, and a page-title search hit that navigates to the page. The owner device pushes a changed author field; Refresh loads revision 2 and shows the new value. The child window resizes to 1440x1024 without overflow, shows the desktop page navigation, and holds no state in browser storage. Lock returns to the empty unlock screen, and a reload proves the service worker controls the page with only the app-shell entries cached. The latest encrypted response, the server SQLite/WAL/SHM bytes, and the static shell contain none of the distinctive plaintext or the passphrase. The child window, temporary notebook, and server are closed.

33. **History depth** (P3-01) opens History, rejects an empty version name in `version-error`, saves a named version, and checks its name, kind, time, and the version count. A case-insensitive duplicate name is rejected without a new version. It creates a temporary page with **New page**, restores the named version through History, and checks the saved content returns and the removed active page falls back to `page-today`. An automatic restore point is listed with its restore-point kind and the reason naming the version; the appended `restore_version` op has a readable History summary. The History panel with the versions area fits 1024 and 1440 widths. Undoing the restore through History brings the temporary page back and enables `redo-op-*`; redo reapplies the restore, appends a linked redo row, and shows a readable `Redo of #...` summary. Undoing the redo again restores the temporary page, then undoing the original page creation returns to the baseline. The named version and restore point are deleted through History, the version list and count return to empty, the page list and all content equal the pre-check baseline, and the op log grew by append-only rows. Chinese copy for the versions panel and Save version is checked before switching back to English.

34. **Sync depth** (P3-02) starts a fresh token-protected sync server, configures the app from the Sync drawer, and joins a second `Notebook` device. With auto-sync off, device B pushes a status change plus an unrelated rating change; the app edits status differently and Sync now shows `conflict-item-0` with kind Same field, the "The Hobbit" label and status field, both previews, and `conflict-apply` disabled until a radio is chosen. Choosing Local and applying pushes revision 3; the chosen status and the remote rating survive and device B pulls them. A temporary paragraph is added on both sides, deleted in the app and edited on device B; the Delete vs edit card shows the deleted-local preview and the edited-remote preview, and choosing Remote restores it in revision 6. Direct SQL edits the same older `op_log` actor in both notebook files and device B appends a newer author op and pushes revision 7; the Older change log card warns that a side's history wins, choosing Local pushes revision 8, device B pulls and sees the local actor name and the author field change, while the unchosen newer op is gone. In the Server snapshot history section, keep 0 shows the localized validation error in `prune-error`; keep 3 and Prune old snapshots report `prune-status` with kept 3, pruned 5, latest 8 and oldest kept 6. The server SQLite file then has only revisions 6, 7 and 8, revision 5 returns 404, revision 6 and latest revision 8 stay readable, the latest envelope is unchanged, the app's base revision 8 and local `op_log` count are unchanged, and a repeated prune reports Pruned 0. Cleanup disables sync, reloads the app, closes device B and the server.

35. **MCP breadth and connection tokens** (P3-03) opens Connections, adds a temporary approval connection and a direct connection through the UI, generates a different token for each, and reads both from the one-time read-only fields. It checks active status, the generic token help and command placeholder (neither embeds the secret), the copy or select fallback, and the expanded drawer at 1024 and 1440 widths. Closing and reopening the drawer removes both plaintext fields while status stays active; renderer state and `localStorage` contain no plaintext token or hash, and SQLite/WAL/SHM contain no plaintext token while each `connections.token_hash` equals the SHA-256 hash. A real stdio MCP client with the approval token lists pages, reads page-today content blocks with nested parent ids, reads the `book` schema, and queues `update_tag_schema`; the pending row appears in History with the agent name, does not change the schema or field maps before **Approve**, then applies the new field default, and History undo restores the old schema and field maps. The direct token applies `update_tag_schema` immediately with agent attribution; its undo restores the schema and fields. Missing and wrong tokens, a token for the other connection, and a rotated or revoked old token return `Unauthorized` `isError` results with no data, op, schema, or field change on an already running server. Rotating the direct token from the drawer invalidates the old token, and the new token works through `ENDPAPER_CONNECTION_TOKEN`. Revoking both tokens hides their values and invalidates them. The temporary connections are deleted, and the original no-token connection, seeded schemas, entity fields, and connection list are restored.

36. **Auto-update UI and dev feed** (P3-04) opens Updates in the normal E2E dev window and checks `data-enabled="false"`, `data-state="idle"`, packaged-build copy, and disabled Check, Download, and Install buttons. It then launches a second real Electron app with an isolated user-data directory and an explicit local generic update feed. The real `electron-updater` reads that feed's `latest.yml`, and the drawer reports `available` for `0.2.0-alpha.2`, enables Check and Download, and leaves Install disabled. The feed sees only the `latest.yml` request. The check does not click Download or Install and does not claim a downloaded or installed update.

The E2E run writes screenshots to `apps/desktop/e2e-artifacts/` (ignored by git). The README uses copies in `docs/screenshots/`.

## Known limits and next steps

The remaining Fennick parity gaps are tracked in [docs/PARITY.md](docs/PARITY.md). A checked item needs a named test or E2E check.

- Auto-sync and live notifications run only while the desktop app is open. A closed app does not sync in the background. Live revision notifications arrive over the sync server's authenticated SSE stream; a device that is offline or has Auto-sync off catches up on its next sync or timer tick.
- Auto-merge covers edits to different fields, blocks, and pages. Same-field edits with different values, delete-versus-edit cases, and changes to older op log rows raise a guided conflict in the Sync panel. Resolve each one with Local or Remote and **Apply chosen sides**; **Use all local** and **Use all remote** remain whole-notebook quick fixes. An older change-log resolution keeps the chosen side's history, so newer ops from the other side may be lost. A device without a stored base snapshot cannot merge fields and gets a whole-notebook Local or Remote choice instead.
- Comments are flat, page-level, plain-text records. There are no replies, threads, reactions, mentions, resolve states, notifications, edits, or deletes; only undoing the adding op removes one. The local author is `You` unless a caller passes a string, and there is no account identity check on the author. Deleting a page keeps its comments under the page id, so undo or trash restore brings them back. Markdown export omits comments. In the local SQLite file, comments are plaintext like the rest of the notebook.
- Live collaboration means revision notifications plus the existing encrypted snapshot pull/merge, not CRDT, presence, cursors, selections, or live per-block co-editing. Concurrent conflicting edits show the conflict banner and the Sync panel's guided choices until you resolve them. An SSE stream carries only a notebook revision number. It is authenticated when it connects; revoking or expiring a token stops new connections but does not close an already-open stream, which continues to receive revision numbers only.
- The sync server supports TLS with `--cert` and `--key`, a global `--token`, a `--tokens` file that scopes tokens to notebook ids, and opt-in accounts with roles, invitations, and share links. In accounts mode, invitation codes are delivered out of band because the server sends no email. There is no password reset, account deletion, or session list UI; expired session, invitation, and share link rows are not pruned. Old encrypted snapshot rows can be pruned by an owner from the Sync drawer or `POST /v1/notebooks/:id/prune`; see Server snapshot pruning.
- Pruning server snapshots is irreversible. `keep` always includes and retains the latest revision; a notebook with no snapshots returns 404. Pruning removes only server snapshot rows, never local `op_log`, local base snapshots, or sync settings. An offline device whose base revision was pruned can still merge only if it keeps its stored local base snapshot; otherwise it gets a whole-notebook conflict. Resolving an older change-log conflict keeps the chosen side's whole history and may drop newer ops from the other side. Use all local and Use all remote replace the whole notebook, not one conflict.
- Share links exist only with `--accounts` and are bearer capability tokens, not per-person memberships. Anyone holding a Viewer or Editor link can use its role until it expires or is revoked, so keep the link private. Any holder of an Editor link can upload encrypted snapshots. The plaintext token is shown only in the create response and on the landing page; lists and SQLite keep no plaintext token, and a lost link token cannot be recovered. The landing page gives desktop sync setup instructions, not a browser notebook editor, and recipients still need the notebook passphrase shared out of band. The server never receives the passphrase or notebook plaintext.
- The read-only web reader at `/app` is installable as a PWA on desktop and mobile browsers. It has no editing, comment posting, page creation, import, export, or other write. It has no native iOS or Android package, no offline notebook data cache (the service worker caches only the app shell), and no localized copy at `/app`, `/ui`, or `/share`; the desktop language selector does not change those pages. The reader shows stored source fields and derives formula and rollup values in the browser, but it does not offer the desktop table, board, calendar, gallery, history, trash, import, or export views.
- Tags are listed by name. Rename updates block tags, entity tags, inline query specs, and the current profile's saved views. Delete keeps block text, removes entity rows and fields, and drops saved views for that tag. Inline views that still name a deleted tag keep their spec and show the unknown-tag state until the tag is restored or the view is edited. Saved views are local, so another device's saved views are not rewritten. Unknown stored icon or color values remain readable in Tag settings as the current value and use the neutral look until the next change writes a palette value. A new custom tag starts with no fields until you add them in **Tag settings**.
- Custom tags with no fields have only a Name column in Table and a single All column in Board.
- Page trash is local-only in `sync_state` key `trash.pages` and is not in sync snapshots, JSON or Markdown export, or another device. History undo of a delete removes its trash entry. Undo of a restore deletes the restored page and does not put it back in trash. A page with child pages cannot be deleted until its children are moved or deleted.
- Redo is single-step per undo row. Only the latest applied change can be redone when that change is an undo row; an undo row that was already redone, or that has a newer applied normal change after it, is stale and is rejected without writing. Undo and redo rows themselves do not clear another undo row's redo. Pending, rejected, and normal applied rows cannot be redone. Redo travels through sync via `redo_of`; concurrent edits on two devices still follow the existing conflict rules.
- Named versions and restore points are local-only in this notebook's `sync_state` key `versions`. They do not sync, travel in JSON or Markdown export, or appear on another device, and there is no automatic count cap or pruning; delete versions to reclaim space. A version stores tags, pages, blocks, entities, comments, and connections only, not op history, sync settings or sync tokens/keys, connection tokens, trash, or local saved views. Restore replaces all current content and can override edits made after the snapshot; it first creates an automatic restore point named `Before restoring <name>` (with a numeric suffix when needed), keeps History append-only by appending one `restore_version` row, and leaves the restore point until it is deleted. Restoring a version preserves the local token hash for a connection name that survives the restore. Restoring a version cannot roll back the change log.
- Undoing an editor delete restores the removed subtree as one op. Sibling position shifts saved in the same editor save are separate `move_block` rows. Undoing a block or entity creation that has since gained children, or a page creation that has since gained blocks added later, is refused with an error until those additions are undone first. Delete rows written before subtree snapshots existed still restore only their single recorded block.
- Bulk editing is available only in the Table view, not Board, Calendar, or Gallery. A bulk field change requires all selected entities to share the current tag and only offers source fields, so formula and rollup fields cannot be bulk edited. A bulk tag change keeps compatible values and applies the new tag defaults to the rest. One batch is one History row; undo restores the whole batch and there is no per-entity undo. Selection is local view state, clears after a successful action, and is not part of a saved view. Bulk actions apply immediately and are not exposed as MCP tools.
- Changing a block's tag keeps a field value only when the new tag defines the same key and the value fits its type and choice options. Missing or incompatible fields take the new tag default, and fields the new tag does not define are dropped. History undo restores the old tag and its exact old field map.
- Relation fields hold a single target entity id, not a list, and there are no reverse-relation fields yet. A rollup uses the single-target relation field named by `relationKey`; evaluators also accept an array of ids defensively, but the UI and schema store one link. A relation field targets one tag and **Tag settings** requires a target; a legacy target tag that is missing stays readable as the current option. Deleting the target tag or moving its entity to another tag leaves the stored id in place, so the relation renders **Missing entity**; undo of a tag delete restores the link. Changing a relation's target tag treats the old id as incompatible and sets the field to empty. Search and Markdown export show the target name; JSON and sync snapshots keep the stored id.
- Formula fields support only decimal numbers, field keys on the same entity, parentheses, unary signs, and `+ - * /`. There are no functions, strings, booleans, exponent operators, arbitrary JavaScript expressions, cross-entity formulas, or plugin-defined formulas. Rollups read one numeric, rating, formula, or rollup field across the resolved targets of a single-target relation and support Sum, Average, Minimum, Maximum, and Count only. Missing, invalid, or cyclic formulas and unresolved, empty, or wrong-type rollup values show `—`; Count returns `0` for an empty or unresolved valid relation. Derived values recompute on every read and are read-only: they never live in `fields_json`, sync snapshots, or op log writes, and attempted field writes that include a computed key are rejected.
- MCP connection tokens are device-local bearer secrets, not user accounts. There is no OAuth, per-tool allowlist, role, or per-entity scope beyond the ten tools: a connection can read all pages and tag schemas and, when its policy allows writes, replace any existing tag's field list and edit entities. A token is shown once, stored only as a local SHA-256 hash, and is not synced, exported, logged, or recoverable. Another device must generate its own token. Connections without a token keep the local no-auth behavior. A source checkout runs the MCP server through Node; the installed app runs the bundled wrapper.
- Only Windows x64 was packaged and tested on this host. macOS and Linux targets are configured in the workflow but have not been built or run. Windows signing and macOS notarization require external credentials; without them the artifacts are unsigned, and the Windows update publisher name is absent until signing exists. Auto-update reaches `available` from a local feed in E2E; no published download, install, or signed update has been verified, and the current published prerelease has no update metadata. The installer automation exists and runs after packaging in the Windows CI job, but was not run on this host because an existing Endpaper installation was detected. The sync server is not in the installer.
- Global search is a case-insensitive literal substring match over page titles, block text, entity names, and field values. There is no fuzzy ranking or full-text index yet.
- Mentions use stable tokens in block text, not a separate table. Labels resolve from current page titles and entity names, so renames update the display and missing targets are marked; a deleted target is not restored by a mention. Markdown export writes readable `@Label` text rather than rich-text Markdown links. Backlinks are derived by scanning existing block text and ignore query, attachment, code, and divider blocks; there is no backlink index.
- Inline views keep one declarative query in a document block and show the tag's schema columns, including formula and rollup columns. They have no nested queries or ad-hoc computed columns. An unknown sort field falls back to Name. Markdown export writes the query summary, not the computed result table.
- Saved views live only in this app profile's `localStorage` under `endpaper.savedViews`, a JSON map keyed by the notebook path. They are not stored in SQLite, notebook export, or sync snapshots, and another device or profile will not see them. Moving the notebook to another path loses the association.
- Date fields store date-only ISO text (`YYYY-MM-DD`) with no time of day, time zone, range, recurrence, or duration. Calendar is a single-date month grid: one entity per date, no multi-day events, and no drag-to-reschedule. It uses the first date field by default, opens on the earliest valid date's month (or the current month when none are dated), and does not show valid dates outside the current month. Month and date-field selection are local component state only. Gallery has a filter and no sort or saved-view settings. Neither Calendar nor Gallery is a `SavedView` kind, a SQLite preference, or a sync/export payload.
- CSV and Markdown import is a one-shot copy into new pages, not a live sync or merge. Markdown follows the shape `exportMarkdown` writes: imported paragraphs that happen to begin with another block's prefix can change kind, quoted or tagged blocks follow Endpaper's existing kind limits, and frontmatter is not supported. CSV preserves types only when the target tag already exists with a schema; a missing tag is created with text fields. Unknown columns and headers are ignored with warnings, derived formula and rollup columns are not imported, and relation cells resolve only by an existing entity id or unique target name. Attachments and inline query summaries are imported as plain text with warnings, and malformed rows or lines are reported rather than repaired. Files are read whole in memory (5000 CSV data row cap) with no streaming.
- Attachments are stored inline as base64 JSON in a block's text, with a 5 MB per-file cap and a 200-character name cap. There is no separate blob store, compression, or large-file streaming yet, so notebook size grows with every attachment. **Open** writes a temporary copy under the OS temp directory and does not clean it up automatically. Rename changes only the stored name.
- Code blocks are plain text in one block with no syntax highlighting, language picker, per-line indentation, or rich inline content. Enter and Shift+Enter add newlines; tag commits and markdown prefix shortcuts are disabled in code, quote, and divider blocks, and mentions and links are not parsed inside code. Quotes can contain mentions and links but cannot be tagged. A divider is an empty block with no editable text. Multi-block delete removes exactly the selected blocks: unselected children stay and are re-leveled to the nearest valid depth. Dragging always moves only the dragged block's subtree, even when other blocks are selected; the moved root takes the target block's depth and descendants keep their relative depth.
- Inline links accept only absolute http/https URLs. Labels escape brackets and collapse newlines. They are stored as Markdown in block text, so text matching `[label](https://example.com)` loads as a link; links inside code blocks stay literal code. Clicking opens the system browser without navigating the app window. Search skips divider blocks, and code text is searchable while its mention-like text is not treated as a link or backlink.

## License

AGPL-3.0-only. See [LICENSE](LICENSE).

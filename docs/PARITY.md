# Fennick parity checklist

This file is the working definition of "full Fennick replacement" for Endpaper. It records the gaps found in the parity review. Re-check the Fennick reference before making a public parity claim; its vendor site was not reachable for a new audit on 2026-12-27.

## Completion rule

An item is complete only when:

- the capability works in the real Electron app, not only in core code;
- a named automated test covers it, and an E2E step exercises it when it touches the UI;
- the README describes it and this checklist is updated;
- `pnpm typecheck`, `pnpm test`, and `pnpm test:e2e` still pass.

A decorative control does not count. The old sidebar Search was a non-interactive label.

## Baseline

Captured on 2026-12-27 at commit `a995ba0` before starting the parity work:

- `pnpm typecheck`: pass
- `pnpm test`: 37 tests passed
- `pnpm test:e2e`: 12 checks passed, 0 console errors
- packaged alpha.1 smoke: pass, including bundled MCP and language switch

## Work order

1. Daily core: search, inline queries, saved views, links and mentions, attachments, page and tag management, editor breadth.
2. Database depth: relations, formulas, rollups, calendar and gallery views, imports.
3. Collaboration and platform: accounts, invitations, sharing, comments, real-time editing, web and mobile.
4. Maturity: version history, undo edges, sync pruning, MCP breadth, packaging for other platforms, localization depth.

## Checklist

### P0: daily core

- [x] **P0-01 Global search.** A real input searches page titles, block text, entity names, and field values across the notebook. Results navigate to the page and block. Keyboard users can choose a result and dismiss the panel. Evidence: `packages/core/test/core.test.ts` search cases, E2E criterion 1c, README What works. Verified 2026-12-27 with `pnpm typecheck`, 45 unit tests, 13 E2E checks, 0 console errors.
- [x] **P0-02 Inline queries.** A document block embeds a filtered view of entities. Editing an entity updates the embedded result. Users can insert, edit, and delete the block. Evidence: 10 core tests in `packages/core/test/inline-query.test.ts`, E2E criterion 1d, README What works. Verified 2026-12-27 with `pnpm typecheck`, 56 unit tests, 14 E2E checks, 0 console errors.
- [x] **P0-03 Saved views.** A tag can keep more than one table or board view with its own filter, sort, and visible columns. The view list survives restart. Evidence: E2E criterion 1e and the SavedView tests in its reload and restart checks. Verified 2026-12-27 with `pnpm typecheck`, 56 unit tests, 15 E2E checks, 0 console errors. Stored locally in `localStorage` under `endpaper.savedViews`; sync and export remain open in P3-07.
- [x] **P0-04 Links, mentions, backlinks.** Pages can link to other pages. Typing `@` mentions a page or entity. Linked pages show what points to them. Evidence: 8 core tests in `packages/core/test/mentions.test.ts`, E2E criterion 1f, README What works. Verified 2026-12-27 with `pnpm typecheck`, 64 unit tests, 16 E2E checks, 0 console errors. Mentions are tokens in block text; backlinks are derived, with no new table or index yet.
- [x] **P0-05 Attachments.** Image and file blocks can be inserted, previewed, renamed, and opened from the local notebook. Evidence: 7 core attachment tests in `packages/core/test/attachments.test.ts`, E2E criterion 1g, README What works. Verified 2026-12-27 with `pnpm typecheck`, 71 unit tests, 17 E2E checks, 0 console errors. Attachments are base64 JSON in block text with a 5 MB cap; large-file storage is open in P3-08.
- [x] **P0-06 Page hierarchy.** Pages can be reordered and nested. Deleting a page keeps a recoverable trash entry beyond one undo click. Evidence: nine new core tests, sync parentId tests, E2E criterion 1h, README What works. Verified 2026-12-27 with `pnpm typecheck`, 83 unit tests, 18 E2E checks, 0 console errors. Page nesting uses `page_parent_id` and syncs; trash stays local in `sync_state` and is open in P3-09.
- [x] **P0-07 Tag management.** Tags can be renamed and deleted, and their icon and color can be edited. Evidence: six new core tests, sync snapshot round-trip tests, the tag management E2E check, README What works. Verified 2026-12-27 with `pnpm typecheck`, 89 unit tests, 19 E2E checks, 0 console errors. Renames update blocks, entities, inline query specs, and local saved views; delete is undoable.
- [x] **P0-08 Editor breadth.** Code blocks, quotes, dividers, text links, multi-block selection, and drag reorder exist. Evidence: six core tests in `packages/core/test/editor-breadth.test.ts`, E2E criteria 2b and 2c, README What works. Verified 2026-12-27 with `pnpm typecheck`, 95 unit tests, 21 E2E checks, 0 console errors. Code is plain monospace text, links accept http/https and store Markdown text, and drag reorder is subtree-based.
- [x] **P0-09 Block metadata.** Tagged blocks keep field values when a tag changes where the new schema allows it, instead of always resetting to defaults. Evidence: eight new core tests, E2E criterion 4b, README What works. Verified 2026-12-27 with `pnpm typecheck`, 103 unit tests, 22 E2E checks, 0 console errors. The field dialog has a tag selector, `setBlockTag` merges compatible fields, and undo restores the exact old fields.

### P1: database depth

- [x] **P1-01 Relation fields.** An entity field can point to another entity and render as a link. Evidence: 11 new core relation tests, one MCP relation test, E2E criterion 4c, README What works. Verified 2026-12-27 with `pnpm typecheck`, 115 unit tests, 23 E2E checks, 0 console errors. Relation fields are single-target with a targetTag, validate existing entities, render links in document/table/board/inline queries, and follow tag renames.
- [x] **P1-02 Formula and rollup fields.** Entities can derive values from their own fields or linked entities. Evidence: 16 new core computed tests, one MCP computed-read test, E2E criterion 4d, README What works. Verified 2026-12-27 with `pnpm typecheck`, 132 unit tests, 24 E2E checks, 0 console errors after one environmental screenshot-timeout retry. Formulas are safe arithmetic over own numeric/computed fields; rollups aggregate a linked target field with sum, avg, min, max or count; derived values are never stored.
- [x] **P1-03 More views.** Calendar and gallery layouts exist alongside table and board. Evidence: date and calendar core tests, E2E criteria 4e and 4f, README What works. Verified 2026-12-27 with `pnpm typecheck`, 140 unit tests, 26 E2E checks, 0 console errors. Date is a date-only source field; calendar is a single-date month grid with an undated list; gallery is a filtered card grid. Both use local view state and are not saved-view kinds.
- [x] **P1-04 Import.** Markdown and CSV notebooks can be imported without losing typed entities or stopping on malformed rows. Evidence: 21 core import tests in `packages/core/test/import.test.ts`, E2E criterion 4g, README Import section. Verified 2026-12-27 with `pnpm typecheck`, 161 unit tests, 27 E2E checks, 0 console errors. CSV maps typed columns to an existing tag schema and skips bad rows with row numbers; Markdown follows the Endpaper export shape and keeps typed entity fields.
- [x] **P1-05 Bulk editing.** Users can select many entities, change a field, tag, or delete them as one undoable action. Evidence: 9 core bulk tests in `packages/core/test/bulk.test.ts`, E2E criterion 4h, README What works. Verified 2026-12-27 with `pnpm typecheck`, 170 unit tests, 28 E2E checks, 0 console errors. Table multi-select performs one bulk_* op per action; one History undo restores every selected value, tag/field map, or deleted subtree. Bulk field changes require one shared tag and omit computed fields; the UI is Table-only.

### P2: collaboration and platform

- [x] **P2-01 Accounts and permissions.** The sync server has users, invitations, and per-notebook roles with a UI. Evidence: 9 new sync-server account tests in `packages/sync-server/test/accounts.test.ts`, real Electron E2E check 29, README Accounts and roles. Verified 2026-12-27 with `pnpm typecheck`, 179 unit tests, 29 E2E checks, 0 unexpected console errors. Accounts are opt-in with `--accounts`; passwords and tokens are hashed, invitations are single-use, viewer/editor/owner roles gate `/v1`, the last owner is protected, and legacy tokens still work.
- [x] **P2-02 Sharing.** A notebook can be shared through a link with read-only or edit access. Evidence: 8 sync-server sharing tests in `packages/sync-server/test/sharing.test.ts`, real Electron E2E check 30, README Share links. Verified 2026-12-27 with `pnpm typecheck`, 187 unit tests, 30 E2E checks, 0 unexpected console errors after one environmental screenshot-timeout retry. Accounts-mode owners create hashed, revocable viewer or editor capability links with expiry; `/share/:token` landing pages give desktop Sync instructions, and `/v1` enforces GET-only for viewer and GET+PUT for editor without exposing plaintext.
- [x] **P2-03 Comments and live collaboration.** Comments and real-time multi-user editing exist without exposing plaintext to the server. Evidence: 10 new core comment/sync-watch tests, 8 new sync-server live tests, real Electron E2E check 31, README Comments and Live collaboration. Verified 2026-12-27 with `pnpm typecheck`, 205 unit tests, 31 E2E checks, 0 unexpected console errors after one environmental screenshot-timeout retry. Page-level comments sync inside the encrypted snapshot; authenticated SSE revision notifications drive the existing auto-sync pull/merge while carrying only revision numbers. Flat page comments, no threads, presence, cursors or CRDT; same-field conflicts still need a merge choice.
- [x] **P2-04 Web and mobile clients.** The notebook is reachable outside the Windows desktop app. Evidence: 5 new sync-server web app tests in `packages/sync-server/test/web-app.test.ts`, real Electron E2E check 32, README Web and mobile (PWA). Verified 2026-12-27 with `pnpm typecheck`, 210 unit tests, 32 E2E checks, 0 unexpected console errors. The sync server serves a read-only installable responsive PWA at `/app`; browser scrypt/AES-GCM/DecompressionStream decryption matches the desktop envelope, plaintext and passphrases stay in the browser, and it works on 390x844 and 1440x1024. No native mobile apps or web writing.

### P3: maturity

- [x] **P3-01 History depth.** Redo, named version snapshots, and restore points exist. Undo edge cases in the README are closed. Evidence: 18 new core history tests, 2 sync-merge tests, real Electron E2E check 33, README History, redo and versions. Verified 2026-12-27 with `pnpm typecheck`, 230 unit tests, 33 E2E checks, 0 unexpected console errors. Redo applies only a current undo row, named local versions restore full content with an automatic restore point and one undoable restore op, and the README undo limits were fixed (subtree delete undo and guarded undo of creations with later children).
- [x] **P3-02 Sync depth.** Old server snapshots can be pruned. Same-field, delete-versus-edit, and older op-log conflicts have guided resolution. Evidence: prune and sync-resolve suites in `packages/sync-server/test/`, extended sync-client tests, real Electron E2E check 34, README Sync conflict and pruning docs. Verified 2026-12-27 with `pnpm typecheck`, 248 unit tests, 34 E2E checks, 0 unexpected console errors after one environmental screenshot-timeout retry. Owners can prune old revisions keeping the newest N; conflicts expose typed details with per-conflict local/remote choices, with whole-notebook force push/pull retained.
- [x] **P3-03 MCP breadth and isolation.** Agents can read pages and change schemas through scoped tools. Each connection can have its own token. Evidence: 17 new core agent-schema/connection-token tests, expanded MCP tests, real Electron E2E check 35, README MCP tools and Connection tokens. Verified 2026-12-28 with `pnpm typecheck`, 273 unit tests, 35 E2E checks, 0 unexpected console errors. Ten MCP tools include list_pages, get_page, get_tag_schema and policy-aware update_tag_schema; optional per-connection SHA-256-hashed local tokens are required by CLI flag/env when set and never enter snapshots or exports.
- [ ] **P3-04 Platform release.** Builds exist for macOS and Linux. Windows signing, a custom icon, auto-update, and installer-wizard automation are in place. **Progress 2026-12-28:** custom icon assets, Windows/macOS/Linux electron-builder targets, GitHub release workflow, env-only signing hooks, auto-update status plumbing with E2E availability check, NSIS installer verification script, and 16 release/update tests are implemented. Verified: `pnpm typecheck`, 289 tests, 36 E2E checks, `pnpm dist:check`, Windows `pnpm package:win` and packaged smoke. **Still unverified / not done:** macOS and Linux builds have not run, no signed Windows artifact exists (no certificate/secrets), no notarized mac artifact exists, no real update download/install or GitHub publication ran, and the full silent installer/uninstall lifecycle did not run locally because an Endpaper install already exists. Remaining work: run the release workflow on clean native runners, configure signing/notarization credentials, run `pnpm verify:installer`, publish a release with latest*.yml, and verify an actual update.
- [ ] **P3-05 Localization depth.** The UI follows the system locale, the language setting lives in the settings dialog, and core messages can be shown in every supported language.
- [ ] **P3-06 Scale and external changes.** Search and views stay responsive on a large notebook, and edits made by another process are picked up without restart.
- [ ] **P3-07 View sync and portability.** Saved views move between devices through encrypted sync and travel with notebook export instead of living only in a local app profile.
- [ ] **P3-08 Large attachment storage.** Attachments move out of inline block text into a blob store with streaming and automatic temp cleanup, and the 5 MB cap is lifted.
- [ ] **P3-09 Trash sync and export.** Deleted-page trash entries travel through encrypted sync and notebook export instead of living only in local `sync_state`.

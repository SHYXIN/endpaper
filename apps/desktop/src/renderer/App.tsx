import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Backlink, BlockInput, ConnectionPolicy, EditorBlock, ImportResult, MergeConflictChoice, NotebookState, PageInfo, SavedView, SavedViewInput, SearchHit, SyncConfigInput, SyncConfigView, SyncConflict, SyncResult, SyncWatchStatus, TagMeta, TagSchema, TrashEntry, VersionInfo } from '@endpaper/core';
import type { AppInfo, PagePayload } from '../preload/index';
import type { UpdateStatus } from '../shared/update';
import { BoardView } from './components/BoardView';
import { CalendarView } from './components/CalendarView';
import { CommentsPanel } from './components/CommentsPanel';
import { ConnectionsDrawer } from './components/ConnectionsDrawer';
import { FieldDialog } from './components/FieldDialog';
import { GalleryView } from './components/GalleryView';
import { GlobalSearch } from './components/GlobalSearch';
import { HistoryDrawer } from './components/HistoryDrawer';
import { ImportDialog } from './components/ImportDialog';
import { PageLinksPanel } from './components/PageLinksPanel';
import { TableView } from './components/TableView';
import { TagSettingsDialog } from './components/TagSettingsDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { SyncDrawer } from './components/SyncDrawer';
import { UpdatesDrawer } from './components/UpdatesDrawer';
import { BlockEditor } from './editor/BlockEditor';
import { EditorContext, type EditorContextValue } from './editor/EditorContext';
import { useI18n, type LanguagePreference } from './i18n';
import {
  LEGACY_SAVED_VIEWS_STORAGE_KEY,
  legacySavedViewsForPath,
  stripLegacySavedViewsEntry,
} from '../shared/savedViewsMigration';
import { tagAppearance } from './tagAppearance';

type View = 'doc' | 'table' | 'board' | 'calendar' | 'gallery';
type SaveStatus = 'saved' | 'saving' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PendingSyncConflict {
  message: string;
  conflict: SyncConflict;
}

function pendingSyncConflict(result: SyncResult): PendingSyncConflict | null {
  if (result.action !== 'conflict') return null;
  const conflict =
    result.conflict ?? {
      localRevision: result.localRevision,
      remoteRevision: result.remoteRevision,
      summary: result.message,
      details: [],
    };
  return { message: result.message, conflict };
}

function firstPageToOpen(pages: PageInfo[]): PageInfo | undefined {
  return pages.find((page) => page.parentId === null) ?? pages[0];
}

interface PageTreeRow {
  page: PageInfo;
  depth: number;
  siblingIndex: number;
  siblingCount: number;
}

function buildPageTree(pages: PageInfo[]): PageTreeRow[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const parentOf = new Map<string, string | null>();
  for (const page of pages) {
    let parentId = page.parentId && page.parentId !== page.id && byId.has(page.parentId) ? page.parentId : null;
    if (parentId) {
      const seen = new Set<string>([page.id]);
      let current: string | null = parentId;
      while (current) {
        if (seen.has(current)) {
          parentId = null;
          break;
        }
        seen.add(current);
        const parent = byId.get(current);
        current = parent && parent.parentId && parent.parentId !== parent.id && byId.has(parent.parentId) ? parent.parentId : null;
      }
    }
    parentOf.set(page.id, parentId);
  }
  const groups = new Map<string | null, PageInfo[]>();
  for (const page of pages) {
    const key = parentOf.get(page.id) ?? null;
    const list = groups.get(key) ?? [];
    list.push(page);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }
  const rows: PageTreeRow[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    const children = groups.get(parentId) ?? [];
    children.forEach((page, siblingIndex) => {
      if (visited.has(page.id)) return;
      visited.add(page.id);
      rows.push({ page, depth, siblingIndex, siblingCount: children.length });
      walk(page.id, depth + 1);
    });
  };
  walk(null, 0);
  for (const page of pages) {
    if (visited.has(page.id)) continue;
    visited.add(page.id);
    rows.push({ page, depth: 0, siblingIndex: 0, siblingCount: 1 });
    walk(page.id, 1);
  }
  return rows;
}

function pageAndDescendantIds(pages: PageInfo[], pageId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const page of pages) {
    if (!page.parentId) continue;
    const list = children.get(page.parentId) ?? [];
    list.push(page.id);
    children.set(page.parentId, list);
  }
  const result = new Set<string>([pageId]);
  const stack = [pageId];
  while (stack.length) {
    const id = stack.pop()!;
    for (const child of children.get(id) ?? []) {
      if (result.has(child)) continue;
      result.add(child);
      stack.push(child);
    }
  }
  return result;
}

function formatDeletedAt(iso: string, language: 'en' | 'zh'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

interface ToastMessage {
  template: string;
  vars?: Record<string, string | number>;
}

// The loading and error boot screens are outside the topbar and have no
// Settings dialog yet, so they keep a minimal preference selector.
function BootLanguagePreference() {
  const { preference, setLanguagePreference, t } = useI18n();
  return (
    <select
      className="language-select"
      data-testid="boot-language-select"
      aria-label={t('Language')}
      value={preference}
      onChange={(event) => setLanguagePreference(event.target.value as LanguagePreference)}
    >
      <option value="system">{t('System (follow system locale)')}</option>
      <option value="en">English</option>
      <option value="zh">简体中文</option>
    </select>
  );
}

export function App() {
  const { t, tc, language } = useI18n();
  const [state, setState] = useState<NotebookState | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [pageData, setPageData] = useState<PagePayload | null>(null);
  const [view, setView] = useState<View>('doc');
  const [dataTag, setDataTag] = useState('book');
  const [editorReload, setEditorReload] = useState(0);
  const [renamingPageId, setRenamingPageId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeletePageId, setConfirmDeletePageId] = useState<string | null>(null);
  const [trash, setTrash] = useState<TrashEntry[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashLoading, setTrashLoading] = useState(true);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [dialogEntityId, setDialogEntityId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [syncConfig, setSyncConfig] = useState<SyncConfigView | null>(null);
  const [watchStatus, setWatchStatus] = useState<SyncWatchStatus | null>(null);
  const [syncWatchEpoch, setSyncWatchEpoch] = useState(0);
  const [syncConflict, setSyncConflict] = useState<PendingSyncConflict | null>(null);
  const [tagSettingsTag, setTagSettingsTag] = useState<string | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [bootError, setBootError] = useState('');
  const [versions, setVersions] = useState<VersionInfo[]>([]);
  const [ready, setReady] = useState(false);

  const activePageIdRef = useRef<string | null>(null);
  const lastRevisionRef = useRef(0);
  const lastDataVersionRef = useRef(0);
  const pendingSaveRef = useRef(false);
  const pendingExternalRefreshRef = useRef(false);
  const saveBaselineDataVersionRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRenameRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const autoSyncBlockedRef = useRef(false);
  const conflictNotifiedRef = useRef<string | null>(null);
  const scrollRequestRef = useRef(0);
  const liveSyncPendingRef = useRef(false);
  const revisionSignalRef = useRef(0);
  const runAutoSyncRef = useRef<(() => Promise<void>) | null>(null);
  const legacyMigrationStartedRef = useRef(false);

  // Store the template and raw values so a language switch re-renders the
  // toast, including the localized core error inside it.
  const showToast = useCallback((template: string, vars?: Record<string, string | number>) => {
    setToast({ template, vars });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 9000);
  }, []);

  const refreshTrash = useCallback(async () => {
    setTrashLoading(true);
    try {
      const entries = await window.endpaper.listTrash();
      setTrash(entries);
      setTrashError(null);
    } catch (error) {
      setTrashError(errorText(error));
    } finally {
      setTrashLoading(false);
    }
  }, []);

  const refreshVersions = useCallback(async () => {
    try {
      setVersions(await window.endpaper.listVersions());
    } catch (error) {
      showToast('Could not load versions: {error}', { error: errorText(error) });
    }
  }, [showToast, t]);

  const applyState = useCallback((next: NotebookState) => {
    setState(next);
    lastRevisionRef.current = next.revision;
    // lastDataVersionRef is deliberately not updated here. It records the
    // data_version whose content is loaded in state and the active page. A
    // local response may already include an external commit; leaving the old
    // token makes the next poll reload the active page for that commit.
  }, []);

  const refreshFromDiskRef = useRef<(() => Promise<void>) | null>(null);
  const refreshFromDisk = useCallback(async () => {
    if (pendingSaveRef.current || saveTimerRef.current) {
      pendingExternalRefreshRef.current = true;
      return;
    }
    let st: NotebookState;
    try {
      st = await window.endpaper.getState();
    } catch {
      return;
    }
    if (pendingSaveRef.current || saveTimerRef.current) {
      pendingExternalRefreshRef.current = true;
      return;
    }
    applyState(st);
    lastDataVersionRef.current = st.dataVersion;
    const current = activePageIdRef.current;
    const pageId =
      current && st.pages.some((page) => page.id === current)
        ? current
        : firstPageToOpen(st.pages)?.id ?? null;
    if (!pageId) {
      activePageIdRef.current = null;
      setActivePageId(null);
      setPageData(null);
      pendingExternalRefreshRef.current = false;
      return;
    }
    try {
      const payload = await window.endpaper.getPage(pageId);
      if (pendingSaveRef.current || saveTimerRef.current) {
        pendingExternalRefreshRef.current = true;
        return;
      }
      if (pageId !== activePageIdRef.current) {
        activePageIdRef.current = pageId;
        setActivePageId(pageId);
      }
      setPageData(payload);
      setEditorReload((n) => n + 1);
      pendingExternalRefreshRef.current = false;
    } catch {
      // The page can be removed by a later external commit. The next poll
      // retries with the state that is already loaded.
    }
  }, [applyState]);

  useEffect(() => {
    refreshFromDiskRef.current = refreshFromDisk;
  }, [refreshFromDisk]);

  useEffect(() => window.endpaper.onUpdateStatus((status) => setUpdateStatus(status)), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [st, appInfo, syncCfg, update] = await Promise.all([
          window.endpaper.getState(),
          window.endpaper.getInfo(),
          window.endpaper.getSyncConfig(),
          window.endpaper.getUpdateStatus(),
        ]);
        if (cancelled) return;
        applyState(st);
        lastDataVersionRef.current = st.dataVersion;
        setInfo(appInfo);
        setSyncConfig(syncCfg);
        setUpdateStatus(update);
        const firstPage = firstPageToOpen(st.pages);
        if (firstPage) {
          const payload = await window.endpaper.getPage(firstPage.id);
          if (cancelled) return;
          setActivePageId(payload.page.id);
          activePageIdRef.current = payload.page.id;
          setPageData(payload);
        }
        setReady(true);
        window.endpaper
          .listTrash()
          .then((entries) => {
            if (cancelled) return;
            setTrash(entries);
            setTrashError(null);
          })
          .catch((error) => {
            if (!cancelled) setTrashError(errorText(error));
          })
          .finally(() => {
            if (!cancelled) setTrashLoading(false);
          });
      } catch (error) {
        if (!cancelled) setBootError(errorText(error));
      }
    })();
    return () => {
      cancelled = true;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [applyState]);

  useEffect(() => {
    activePageIdRef.current = activePageId;
  }, [activePageId]);

  // One-time bridge from the old renderer profile store to notebook content.
  // Core validates each record, skips missing tags and duplicate ids, and owns
  // the op-logged write. Only this notebook path's legacy entry is removed,
  // and only after that call succeeds. Other notebook paths stay untouched.
  useEffect(() => {
    if (!ready || !state || legacyMigrationStartedRef.current) return;
    legacyMigrationStartedRef.current = true;
    let raw: string | null;
    try {
      raw = window.localStorage.getItem(LEGACY_SAVED_VIEWS_STORAGE_KEY);
    } catch {
      return;
    }
    const legacyViews = legacySavedViewsForPath(raw, state.path);
    if (legacyViews === null) return;
    void (async () => {
      try {
        const res = await window.endpaper.importSavedViews(legacyViews);
        applyState(res.state);
        let latestRaw: string | null;
        try {
          latestRaw = window.localStorage.getItem(LEGACY_SAVED_VIEWS_STORAGE_KEY);
        } catch {
          return;
        }
        const remaining = stripLegacySavedViewsEntry(latestRaw, res.state.path);
        if (remaining === undefined) return;
        try {
          if (remaining === null) window.localStorage.removeItem(LEGACY_SAVED_VIEWS_STORAGE_KEY);
          else window.localStorage.setItem(LEGACY_SAVED_VIEWS_STORAGE_KEY, remaining);
        } catch {
          // Core is idempotent by view id, so a later load can retry cleanup.
        }
      } catch {
        // Keep the legacy entry for a later load when the core import fails.
      }
    })();
  }, [applyState, ready, state]);

  useEffect(() => {
    if (historyOpen) void refreshVersions();
  }, [historyOpen, refreshVersions]);

  const patchEntity = useCallback(
    async (entityId: string, patch: Record<string, unknown>) => {
      const res = await window.endpaper.updateEntityFields(entityId, patch);
      applyState(res.state);
      return res.result;
    },
    [applyState],
  );

  const handleEditorChange = useCallback(
    (blocks: BlockInput[]) => {
      const pageId = activePageIdRef.current;
      if (!pageId) return;
      if (!pendingSaveRef.current) {
        // data_version only changes when another connection commits. Keep the
        // value this edit session started from to spot an external commit
        // that lands while the debounce or save is pending.
        saveBaselineDataVersionRef.current = lastDataVersionRef.current;
      }
      pendingSaveRef.current = true;
      setSaveStatus('saving');
      const seq = ++editSeqRef.current;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(async () => {
        saveTimerRef.current = null;
        try {
          const res = await window.endpaper.savePage(pageId, blocks);
          applyState(res.state);
          if (pageId === activePageIdRef.current && seq === editSeqRef.current) {
            setPageData(res.page);
            lastDataVersionRef.current = res.state.dataVersion;
            pendingSaveRef.current = false;
            setSaveStatus('saved');
            if (liveSyncPendingRef.current) void runAutoSyncRef.current?.();
            if (
              pendingExternalRefreshRef.current ||
              res.state.dataVersion !== saveBaselineDataVersionRef.current
            ) {
              // The typed text is stored now, so reloading cannot lose it.
              pendingExternalRefreshRef.current = false;
              void refreshFromDiskRef.current?.();
            }
          }
        } catch (error) {
          pendingSaveRef.current = false;
          setSaveStatus('error');
          showToast('Save failed: {error}', { error: errorText(error) });
        }
      }, 300);
    },
    [applyState, showToast, t],
  );

  const reloadPage = useCallback(async (pageId: string, bumpEditor: boolean) => {
    const payload = await window.endpaper.getPage(pageId);
    if (pageId === activePageIdRef.current) {
      setPageData(payload);
      if (bumpEditor) setEditorReload((n) => n + 1);
    }
    return payload;
  }, []);

  const handleAddComment = useCallback(
    async (pageId: string, body: string) => {
      const res = await window.endpaper.addComment(pageId, body);
      applyState(res.state);
      return res.comment;
    },
    [applyState],
  );

  const handleSetBlockTag = useCallback(
    async (blockId: string, newTag: string | null) => {
      const res = await window.endpaper.setBlockTag(blockId, newTag);
      applyState(res.state);
      const pageId = activePageIdRef.current;
      if (pageId) await reloadPage(pageId, true);
    },
    [applyState, reloadPage],
  );

  // Poll for writes made by the MCP server, another Notebook connection, or
  // raw SQL in another process and refresh the UI. PRAGMA data_version catches
  // commits that add no op_log row; the revision catches this connection's
  // own op_log writes and any missed stamp edge.
  useEffect(() => {
    const timer = setInterval(async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const stamp = await window.endpaper.getChangeStamp();
        const changed =
          stamp.revision !== lastRevisionRef.current || stamp.dataVersion !== lastDataVersionRef.current;
        if (!changed) return;
        if (pendingSaveRef.current || saveTimerRef.current) {
          pendingExternalRefreshRef.current = true;
          return;
        }
        await refreshFromDiskRef.current?.();
      } catch {
        // transient polling errors are ignored; the next tick retries
      } finally {
        pollInFlightRef.current = false;
      }
    }, 700);
    return () => clearInterval(timer);
  }, []);

  const openPage = useCallback(async (pageId: string) => {
    const payload = await window.endpaper.getPage(pageId);
    activePageIdRef.current = pageId;
    setActivePageId(pageId);
    setPageData(payload);
    setEditorReload((n) => n + 1);
    setView('doc');
  }, []);

  const revealBlock = useCallback((pageId: string, blockId: string, request: number) => {
    const started = Date.now();
    const tryReveal = () => {
      if (scrollRequestRef.current !== request || activePageIdRef.current !== pageId) return;
      const target = document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(`block-${blockId}`)}"]`);
      if (target) {
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
        target.classList.add('search-target');
        window.setTimeout(() => target.classList.remove('search-target'), 2200);
        return;
      }
      if (Date.now() - started < 2500) requestAnimationFrame(tryReveal);
    };
    requestAnimationFrame(tryReveal);
  }, []);

  const handleSearchHit = useCallback(
    async (hit: SearchHit) => {
      const request = ++scrollRequestRef.current;
      try {
        await openPage(hit.pageId);
      } catch (error) {
        showToast('Could not open search result: {error}', { error: errorText(error) });
        return;
      }
      if (hit.kind === 'page') return;
      revealBlock(hit.pageId, hit.id, request);
    },
    [openPage, revealBlock, showToast, t],
  );

  const revealPageBlock = useCallback(
    async (pageId: string, blockId: string) => {
      const request = ++scrollRequestRef.current;
      try {
        await openPage(pageId);
      } catch (error) {
        showToast('Could not open link: {error}', { error: errorText(error) });
        return;
      }
      revealBlock(pageId, blockId, request);
    },
    [openPage, revealBlock, showToast, t],
  );

  const handleOpenMention = useCallback(
    (kind: 'page' | 'entity', id: string) => {
      if (kind === 'page') {
        if (!state?.pages.some((page) => page.id === id)) {
          showToast('This page no longer exists.');
          return;
        }
        void openPage(id).catch((error) =>
          showToast('Could not open link: {error}', { error: errorText(error) }),
        );
        return;
      }
      const entity = state?.entities.find((candidate) => candidate.id === id);
      if (!entity?.pageId) {
        showToast('This entity no longer exists.');
        return;
      }
      void revealPageBlock(entity.pageId, entity.blockId);
    },
    [state?.pages, state?.entities, openPage, revealPageBlock, showToast, t],
  );

  const handleOpenBacklink = useCallback(
    (backlink: Backlink) => {
      void revealPageBlock(backlink.pageId, backlink.blockId);
    },
    [revealPageBlock],
  );

  const handleNewPage = useCallback(async () => {
    try {
      const res = await window.endpaper.createPage(t('Untitled page'));
      applyState(res.state);
      activePageIdRef.current = res.page.page.id;
      setActivePageId(res.page.page.id);
      setPageData(res.page);
      setEditorReload((n) => n + 1);
      setView('doc');
    } catch (error) {
      showToast('Could not create a page: {error}', { error: errorText(error) });
    }
  }, [applyState, showToast, t]);

  const handleRenamePage = useCallback(
    async (pageId: string, title: string) => {
      try {
        const res = await window.endpaper.renamePage(pageId, title);
        applyState(res.state);
        if (activePageIdRef.current === pageId) setPageData(res.page);
        setRenamingPageId(null);
      } catch (error) {
        showToast('Rename failed: {error}', { error: errorText(error) });
      }
    },
    [applyState, showToast, t],
  );

  const handleDeletePage = useCallback(
    async (pageId: string) => {
      try {
        if (activePageIdRef.current === pageId) {
          if (saveTimerRef.current) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
          }
          pendingSaveRef.current = false;
        }
        const res = await window.endpaper.deletePage(pageId);
        applyState(res.state);
        setTrash(res.trash);
        setTrashError(null);
        setTrashLoading(false);
        setConfirmDeletePageId(null);
        if (activePageIdRef.current === pageId) {
          const next = firstPageToOpen(res.state.pages);
          if (next) {
            const payload = await window.endpaper.getPage(next.id);
            activePageIdRef.current = next.id;
            setActivePageId(next.id);
            setPageData(payload);
            setEditorReload((n) => n + 1);
          }
        }
      } catch (error) {
        showToast('Delete failed: {error}', { error: errorText(error) });
      }
    },
    [applyState, showToast, t],
  );

  const handleSetPageParent = useCallback(
    async (pageId: string, parentId: string | null) => {
      try {
        const res = await window.endpaper.setPageParent(pageId, parentId);
        applyState(res.state);
        if (activePageIdRef.current === pageId) setPageData(res.page);
      } catch (error) {
        setState((previous) => (previous ? { ...previous } : previous));
        showToast('Move failed: {error}', { error: errorText(error) });
      }
    },
    [applyState, showToast, t],
  );

  const handleMovePage = useCallback(
    async (pageId: string, direction: 'up' | 'down') => {
      try {
        const res = await window.endpaper.movePage(pageId, direction);
        applyState(res.state);
        if (activePageIdRef.current === pageId) setPageData(res.page);
      } catch (error) {
        showToast('Move failed: {error}', { error: errorText(error) });
      }
    },
    [applyState, showToast, t],
  );

  const handleToggleTrash = useCallback(() => {
    if (!trashOpen) void refreshTrash();
    setTrashOpen(!trashOpen);
  }, [trashOpen, refreshTrash]);

  const handleRestoreTrashPage = useCallback(
    async (pageId: string) => {
      try {
        const res = await window.endpaper.restoreTrashPage(pageId);
        applyState(res.state);
        setTrash(res.trash);
        setTrashError(null);
        setTrashLoading(false);
        setRenamingPageId(null);
        setConfirmDeletePageId(null);
        activePageIdRef.current = res.page.page.id;
        setActivePageId(res.page.page.id);
        setPageData(res.page);
        setEditorReload((n) => n + 1);
        setView('doc');
      } catch (error) {
        showToast('Restore failed: {error}', { error: errorText(error) });
      }
    },
    [applyState, showToast, t],
  );

  const handlePurgeTrashPage = useCallback(
    async (pageId: string) => {
      try {
        const res = await window.endpaper.purgeTrashPage(pageId);
        setTrash(res.trash);
        setTrashError(null);
        setTrashLoading(false);
      } catch (error) {
        showToast('Purge failed: {error}', { error: errorText(error) });
      }
    },
    [showToast, t],
  );

  const reconcileTagSelection = useCallback((next: NotebookState) => {
    setDataTag((current) => (next.tags.some((tag) => tag.name === current) ? current : next.tags[0]?.name ?? current));
    setTagSettingsTag((current) => (current && next.tags.some((tag) => tag.name === current) ? current : null));
    setDialogEntityId((current) => (current && next.entities.some((entity) => entity.id === current) ? current : null));
    if (next.tags.length === 0) setView((current) => (current === 'doc' ? current : 'doc'));
  }, []);

  const handleImported = useCallback(
    async (next: NotebookState, result: ImportResult) => {
      applyState(next);
      reconcileTagSelection(next);
      if (result.pageIds.length > 0) await openPage(result.pageIds[0]);
    },
    [applyState, reconcileTagSelection, openPage],
  );

  const afterOpChange = useCallback(
    async (res: { state: NotebookState }) => {
      applyState(res.state);
      // afterOpChange reloads the active page below, so this token matches the
      // content the state and page now hold in full.
      lastDataVersionRef.current = res.state.dataVersion;
      reconcileTagSelection(res.state);
      const currentPageId = activePageIdRef.current;
      const pageId =
        currentPageId && res.state.pages.some((page) => page.id === currentPageId)
          ? currentPageId
          : firstPageToOpen(res.state.pages)?.id ?? null;
      if (pageId) {
        if (pageId !== currentPageId) {
          activePageIdRef.current = pageId;
          setActivePageId(pageId);
        }
        await reloadPage(pageId, true);
      } else {
        activePageIdRef.current = null;
        setActivePageId(null);
        setPageData(null);
      }
      await refreshTrash();
    },
    [applyState, reconcileTagSelection, reloadPage, refreshTrash],
  );

  const handleBulkUpdateField = useCallback(
    async (entityIds: string[], fieldKey: string, value: unknown) => {
      await afterOpChange(await window.endpaper.bulkUpdateField(entityIds, fieldKey, value));
    },
    [afterOpChange],
  );

  const handleBulkSetTag = useCallback(
    async (entityIds: string[], newTag: string | null) => {
      await afterOpChange(await window.endpaper.bulkSetTag(entityIds, newTag));
    },
    [afterOpChange],
  );

  const handleBulkDelete = useCallback(
    async (entityIds: string[]) => {
      await afterOpChange(await window.endpaper.bulkDeleteEntities(entityIds));
    },
    [afterOpChange],
  );

  const handleRenameTag = useCallback(
    async (oldName: string, newName: string): Promise<TagSchema> => {
      const res = await window.endpaper.renameTag(oldName, newName);
      setDataTag((current) => (current === oldName ? res.tag.name : current));
      setTagSettingsTag((current) => (current === oldName ? res.tag.name : current));
      await afterOpChange(res);
      return res.tag;
    },
    [afterOpChange],
  );

  const handleUpdateTagMeta = useCallback(
    async (name: string, meta: TagMeta): Promise<TagSchema> => {
      const res = await window.endpaper.updateTagMeta(name, meta);
      applyState(res.state);
      return res.tag;
    },
    [applyState],
  );

  const handleDeleteTag = useCallback(
    async (name: string): Promise<void> => {
      const res = await window.endpaper.deleteTag(name);
      await afterOpChange(res);
    },
    [afterOpChange],
  );

  const handleCreateSavedView = useCallback(
    async (draft: SavedViewInput): Promise<SavedView> => {
      const res = await window.endpaper.createSavedView(draft);
      await afterOpChange(res);
      return res.view;
    },
    [afterOpChange],
  );

  const handleDeleteSavedView = useCallback(
    async (id: string): Promise<void> => {
      await afterOpChange(await window.endpaper.deleteSavedView(id));
    },
    [afterOpChange],
  );

  const handleApprove = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.approveOp(id));
      } catch (error) {
        showToast('Approve failed: {error}', { error: errorText(error) });
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleReject = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.rejectOp(id));
      } catch (error) {
        showToast('Reject failed: {error}', { error: errorText(error) });
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleUndo = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.undoOp(id));
      } catch (error) {
        showToast('Undo failed: {error}', { error: errorText(error) });
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleRedo = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.redoOp(id));
      } catch (error) {
        showToast('Redo failed: {error}', { error: errorText(error) });
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleSaveVersion = useCallback(
    async (name: string) => {
      const res = await window.endpaper.saveVersion(name);
      applyState(res.state);
      setVersions(await window.endpaper.listVersions());
    },
    [applyState],
  );

  const handleRestoreVersion = useCallback(
    async (id: string) => {
      const res = await window.endpaper.restoreVersion(id);
      await afterOpChange(res);
      setVersions(await window.endpaper.listVersions());
    },
    [afterOpChange],
  );

  const handleDeleteVersion = useCallback(
    async (id: string) => {
      const res = await window.endpaper.deleteVersion(id);
      applyState(res.state);
      setVersions(await window.endpaper.listVersions());
    },
    [applyState],
  );

  const handleApproveAll = useCallback(
    async (ids: number[]) => {
      try {
        let last: { state: NotebookState } | null = null;
        for (const id of ids) last = await window.endpaper.approveOp(id);
        if (last) await afterOpChange(last);
      } catch (error) {
        showToast('Approve failed: {error}', { error: errorText(error) });
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleRejectAll = useCallback(
    async (ids: number[]) => {
      try {
        let last: { state: NotebookState } | null = null;
        for (const id of ids) last = await window.endpaper.rejectOp(id);
        if (last) await afterOpChange(last);
      } catch (error) {
        showToast('Reject failed: {error}', { error: errorText(error) });
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleCreateConnection = useCallback(
    async (name: string, policy: ConnectionPolicy) => {
      const res = await window.endpaper.createConnection(name, policy);
      applyState(res.state);
    },
    [applyState],
  );

  const handleSetConnectionPolicy = useCallback(
    async (name: string, policy: ConnectionPolicy) => {
      const res = await window.endpaper.setConnectionPolicy(name, policy);
      applyState(res.state);
    },
    [applyState],
  );

  const handleDeleteConnection = useCallback(
    async (name: string) => {
      const res = await window.endpaper.deleteConnection(name);
      applyState(res.state);
    },
    [applyState],
  );

  const handleGenerateConnectionToken = useCallback(
    async (name: string): Promise<string> => {
      const res = await window.endpaper.setConnectionToken(name);
      applyState(res.state);
      return res.token;
    },
    [applyState],
  );

  const handleRevokeConnectionToken = useCallback(
    async (name: string) => {
      const res = await window.endpaper.clearConnectionToken(name);
      applyState(res.state);
    },
    [applyState],
  );

  const handleExport = useCallback(async () => {
    try {
      const res = await window.endpaper.exportNotebook();
      applyState(res.state);
      showToast('Exported Markdown and JSON:\n{markdownPath}\n{jsonPath}', {
        markdownPath: res.files.markdownPath,
        jsonPath: res.files.jsonPath,
      });
    } catch (error) {
      showToast('Export failed: {error}', { error: errorText(error) });
    }
  }, [applyState, showToast]);

  const handleConfigureSync = useCallback(
    async (input: SyncConfigInput) => {
      const res = await window.endpaper.configureSync(input);
      applyState(res.state);
      setSyncConfig(res.config);
      setSyncWatchEpoch((n) => n + 1);
      setWatchStatus(null);
      liveSyncPendingRef.current = false;
      autoSyncBlockedRef.current = false;
      conflictNotifiedRef.current = null;
      setSyncConflict(null);
    },
    [applyState],
  );

  const handleDisableSync = useCallback(async () => {
    const res = await window.endpaper.disableSync();
    applyState(res.state);
    setSyncConfig(res.config);
    setSyncWatchEpoch((n) => n + 1);
    setWatchStatus(null);
    liveSyncPendingRef.current = false;
    autoSyncBlockedRef.current = false;
    conflictNotifiedRef.current = null;
    setSyncConflict(null);
  }, [applyState]);

  const reloadAfterSync = useCallback(
    async (nextState: NotebookState) => {
      applyState(nextState);
      lastDataVersionRef.current = nextState.dataVersion;
      const current = activePageIdRef.current;
      const pageId =
        current && nextState.pages.some((page) => page.id === current)
          ? current
          : firstPageToOpen(nextState.pages)?.id ?? null;
      if (pageId) {
        const payload = await window.endpaper.getPage(pageId);
        activePageIdRef.current = pageId;
        setActivePageId(pageId);
        setPageData(payload);
        setEditorReload((n) => n + 1);
      }
    },
    [applyState],
  );

  const handleSyncNow = useCallback(
    async (force?: 'push' | 'pull', resolutions?: Record<string, MergeConflictChoice>): Promise<SyncResult> => {
      if (pendingSaveRef.current || saveTimerRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 450));
      }
      syncInFlightRef.current = true;
      try {
        const res = await window.endpaper.syncNow({
          ...(force ? { force } : {}),
          ...(resolutions ? { resolutions } : {}),
        });
        setSyncConfig(res.config);
        const pending = pendingSyncConflict(res.result);
        if (pending) {
          autoSyncBlockedRef.current = true;
          conflictNotifiedRef.current = res.result.message;
          setSyncConflict(pending);
        } else {
          autoSyncBlockedRef.current = false;
          conflictNotifiedRef.current = null;
          setSyncConflict(null);
        }
        await reloadAfterSync(res.state);
        return res.result;
      } finally {
        syncInFlightRef.current = false;
        if (liveSyncPendingRef.current && !autoSyncBlockedRef.current) {
          window.setTimeout(() => void runAutoSyncRef.current?.(), 0);
        }
      }
    },
    [reloadAfterSync],
  );

  const handleSetAutoSync = useCallback(async (enabled: boolean) => {
    const res = await window.endpaper.setSyncAutoSync(enabled);
    setSyncConfig(res.config);
    if (enabled) autoSyncBlockedRef.current = false;
    else liveSyncPendingRef.current = false;
  }, []);

  const handlePruneRemoteRevisions = useCallback(async (keep: number) => {
    const res = await window.endpaper.pruneSyncRevisions(keep);
    return res.result;
  }, []);

  const handleCheckForUpdates = useCallback(async () => {
    try {
      setUpdateStatus(await window.endpaper.checkForUpdates());
    } catch (error) {
      showToast('Update failed: {error}', { error: errorText(error) });
    }
  }, [showToast, t]);

  const handleDownloadUpdate = useCallback(async () => {
    try {
      setUpdateStatus(await window.endpaper.downloadUpdate());
    } catch (error) {
      showToast('Update failed: {error}', { error: errorText(error) });
    }
  }, [showToast, t]);

  const handleInstallUpdate = useCallback(async () => {
    try {
      await window.endpaper.installUpdate();
    } catch (error) {
      showToast('Update failed: {error}', { error: errorText(error) });
    }
  }, [showToast, t]);

  const activeSchema: TagSchema | null = useMemo(() => {
    if (!state) return null;
    return state.tags.find((tag) => tag.name === dataTag) ?? state.tags[0] ?? null;
  }, [state, dataTag]);
  const activeEntities = useMemo(
    () => (activeSchema && state ? state.entities.filter((entity) => entity.tag === activeSchema.name) : []),
    [state, activeSchema],
  );
  useEffect(() => {
    if (!activeSchema && view !== 'doc') setView('doc');
  }, [activeSchema, view]);
  const entityMap = useMemo(() => new Map((state?.entities ?? []).map((entity) => [entity.id, entity])), [state]);
  const dialogEntity = dialogEntityId ? state?.entities.find((entity) => entity.id === dialogEntityId) ?? null : null;
  const dialogSchema = dialogEntity ? state?.tags.find((tag) => tag.name === dialogEntity.tag) ?? null : null;
  const tagSettingsSchema = tagSettingsTag ? state?.tags.find((tag) => tag.name === tagSettingsTag) ?? null : null;
  const pendingCount = state ? state.ops.filter((op) => op.status === 'pending').length : 0;
  const pageRows = useMemo(() => buildPageTree(state?.pages ?? []), [state?.pages]);
  const activeComments = useMemo(
    () =>
      state && pageData ? state.comments.filter((comment) => comment.pageId === pageData.page.id) : [],
    [state, pageData],
  );

  const editorContext = useMemo<EditorContextValue>(
    () => ({
      entities: entityMap,
      tags: state?.tags ?? [],
      pages: state?.pages ?? [],
      activePageId,
      onEditEntity: (entityId) => setDialogEntityId(entityId),
      onOpenTag: (tag) => {
        setDataTag(tag);
        setView('table');
      },
      onToggleTask: (entityId) => {
        const entity = entityMap.get(entityId);
        if (!entity) return;
        const nextStatus = entity.fields.status === 'Done' ? 'To do' : 'Done';
        void patchEntity(entityId, { status: nextStatus }).catch((error) =>
          showToast('Update failed: {error}', { error: errorText(error) }),
        );
      },
      onOpenMention: handleOpenMention,
      onOpenLink: (href) => {
        void window.endpaper
          .openLink(href)
          .then((result) => {
            if (!result.ok) {
              showToast('Could not open link: {error}', { error: result.error ?? t('Unknown error') });
            }
          })
          .catch((error) => showToast('Could not open link: {error}', { error: errorText(error) }));
      },
    }),
    [entityMap, state?.tags, state?.pages, activePageId, patchEntity, showToast, t, handleOpenMention],
  );

  const runAutoSync = useCallback(async () => {
    if (syncInFlightRef.current || autoSyncBlockedRef.current) return;
    if (pendingSaveRef.current || saveTimerRef.current) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('input, select, textarea, .endpaper-editor')) return;
    const signalAtStart = revisionSignalRef.current;
    syncInFlightRef.current = true;
    try {
      const res = await window.endpaper.syncNow({});
      setSyncConfig(res.config);
      const pending = pendingSyncConflict(res.result);
      if (pending) {
        autoSyncBlockedRef.current = true;
        liveSyncPendingRef.current = false;
        setSyncConflict(pending);
        if (conflictNotifiedRef.current !== res.result.message) {
          conflictNotifiedRef.current = res.result.message;
          showToast('Sync conflict: {message}', { message: res.result.message });
        }
      } else {
        autoSyncBlockedRef.current = false;
        conflictNotifiedRef.current = null;
        setSyncConflict(null);
        if (res.result.action === 'pulled' || res.result.action === 'pushed') {
          await reloadAfterSync(res.state);
        }
        if (revisionSignalRef.current === signalAtStart) liveSyncPendingRef.current = false;
      }
    } catch {
      // Auto-sync retries on the next timer tick or revision notification and stays quiet on transient errors.
      liveSyncPendingRef.current = false;
    } finally {
      syncInFlightRef.current = false;
      if (liveSyncPendingRef.current && !autoSyncBlockedRef.current) {
        window.setTimeout(() => void runAutoSyncRef.current?.(), 0);
      }
    }
  }, [reloadAfterSync, showToast, t]);

  useEffect(() => {
    runAutoSyncRef.current = runAutoSync;
  }, [runAutoSync]);

  useEffect(() => {
    if (!syncConfig?.configured || syncConfig.autoSync === false) return;
    const interval = Math.max(250, info?.syncIntervalMs ?? 15000);
    const timer = setInterval(() => {
      void runAutoSync();
    }, interval);
    return () => clearInterval(timer);
  }, [syncConfig?.configured, syncConfig?.autoSync, info?.syncIntervalMs, runAutoSync]);

  // A remote revision notification wakes the same auto-sync path without waiting for the timer.
  useEffect(() => {
    if (!syncConfig?.configured || syncConfig.autoSync === false) return;
    return window.endpaper.onSyncRevision(() => {
      revisionSignalRef.current += 1;
      liveSyncPendingRef.current = true;
      void runAutoSyncRef.current?.();
    });
  }, [syncConfig?.configured, syncConfig?.autoSync]);

  useEffect(() => {
    return window.endpaper.onSyncWatchStatus((status) => setWatchStatus(status));
  }, []);

  // Start the authenticated live watcher whenever auto-sync is on and a sync target exists.
  // Re-run when the config changes (including token updates via syncWatchEpoch) and stop on dispose.
  useEffect(() => {
    if (
      !syncConfig?.configured ||
      syncConfig.autoSync === false ||
      !syncConfig.serverUrl ||
      !syncConfig.notebookId
    ) {
      return;
    }
    let active = true;
    void window.endpaper.startSyncWatch().catch((error) => {
      if (active) setWatchStatus({ state: 'error', error: errorText(error) });
    });
    return () => {
      active = false;
      void window.endpaper.stopSyncWatch().catch(() => {});
    };
  }, [
    syncConfig?.configured,
    syncConfig?.autoSync,
    syncConfig?.serverUrl,
    syncConfig?.notebookId,
    syncConfig?.hasToken,
    syncWatchEpoch,
  ]);

  // A revision that arrived while an input or the editor was focused is flushed as soon as focus leaves.
  useEffect(() => {
    const onFocusOut = () => {
      if (!liveSyncPendingRef.current) return;
      window.setTimeout(() => {
        if (liveSyncPendingRef.current) void runAutoSyncRef.current?.();
      }, 0);
    };
    document.addEventListener('focusout', onFocusOut);
    return () => document.removeEventListener('focusout', onFocusOut);
  }, []);

  if (bootError) {
    return (
      <div className="boot-screen" data-testid="boot-error">
        <h1>{t('Endpaper could not open this notebook')}</h1>
        <pre>{tc(bootError)}</pre>
        <BootLanguagePreference />
      </div>
    );
  }

  if (!ready || !state) {
    return (
      <div className="boot-screen" data-testid="loading">
        <span>{t('Opening notebook…')}</span>
        <BootLanguagePreference />
      </div>
    );
  }

  const tagCounts = new Map<string, number>();
  for (const entity of state.entities) tagCounts.set(entity.tag, (tagCounts.get(entity.tag) ?? 0) + 1);

  return (
    <div className="app">
      <aside className="sidebar" aria-label={t('Notebook navigation')}>
        <div className="brand">
          <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 4.5h9.5L19 9v10.5H5z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
            <path d="M14.2 4.7V9H18.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
            <path d="M8 12.5h8M8 15.5h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <span className="brand-name">Endpaper</span>
          <span className="alpha-chip">alpha</span>
        </div>
        <GlobalSearch tags={state.tags} onOpenHit={(hit) => void handleSearchHit(hit)} />
        <nav className="nav" aria-label={t('Views')}>
          <button type="button" className={`nav-item${view === 'doc' ? ' is-active' : ''}`} data-testid="nav-document" onClick={() => setView('doc')}>
            <span aria-hidden="true">☀</span> {t('Today')}
          </button>
          <button type="button" className={`nav-item${view === 'table' ? ' is-active' : ''}`} data-testid="nav-table" onClick={() => setView('table')}>
            <span aria-hidden="true">▦</span> {t('Library')}
          </button>
          <button type="button" className={`nav-item${view === 'board' ? ' is-active' : ''}`} data-testid="nav-board" onClick={() => setView('board')}>
            <span aria-hidden="true">▤</span> {t('Board')}
          </button>
        </nav>

        <div className="side-section">{t('Pages')}</div>
        <div className="page-list">
          {pageRows.map(({ page, depth, siblingIndex, siblingCount }) => {
            const indentStyle = { paddingLeft: depth * 16 };
            if (renamingPageId === page.id) {
              return (
                <div key={page.id} className="page-block" data-depth={depth} data-page-id={page.id} style={indentStyle}>
                  <div className="page-row is-editing" data-testid={`page-row-${page.id}`} data-page-id={page.id} data-depth={depth}>
                    <span className="page-icon" aria-hidden="true">
                      ▤
                    </span>
                    <input
                      className="page-rename-input"
                      data-testid="rename-page-input"
                      aria-label={t('Rename {title}', { title: page.title })}
                      autoFocus
                      value={renameDraft}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          event.currentTarget.blur();
                        } else if (event.key === 'Escape') {
                          cancelRenameRef.current = true;
                          event.currentTarget.blur();
                        }
                      }}
                      onBlur={() => {
                        if (cancelRenameRef.current) {
                          cancelRenameRef.current = false;
                          setRenamingPageId(null);
                          return;
                        }
                        const nextTitle = renameDraft.trim();
                        if (nextTitle && nextTitle !== page.title) void handleRenamePage(page.id, nextTitle);
                        else setRenamingPageId(null);
                      }}
                    />
                  </div>
                </div>
              );
            }
            if (confirmDeletePageId === page.id) {
              return (
                <div key={page.id} className="page-block" data-depth={depth} data-page-id={page.id} style={indentStyle}>
                  <div
                    className="page-row is-confirming"
                    data-testid={`delete-row-${page.id}`}
                    data-page-id={page.id}
                    data-depth={depth}
                  >
                    <span className="page-confirm-text">{t('Delete "{title}"?', { title: page.title })}</span>
                    <button
                      type="button"
                      className="btn-small danger"
                      data-testid={`confirm-delete-page-${page.id}`}
                      onClick={() => void handleDeletePage(page.id)}
                    >
                      {t('Delete')}
                    </button>
                    <button
                      type="button"
                      className="btn-small"
                      data-testid={`cancel-delete-page-${page.id}`}
                      onClick={() => setConfirmDeletePageId(null)}
                    >
                      {t('Cancel')}
                    </button>
                  </div>
                </div>
              );
            }
            const excluded = pageAndDescendantIds(state.pages, page.id);
            const parentTargets = state.pages.filter((candidate) => !excluded.has(candidate.id));
            const isCurrent = page.id === activePageId;
            return (
              <div
                key={page.id}
                className={`page-block${isCurrent ? ' is-current' : ''}`}
                data-depth={depth}
                data-page-id={page.id}
                style={indentStyle}
              >
                <div
                  className={`page-row${isCurrent ? ' is-current' : ''}`}
                  data-testid={`page-row-${page.id}`}
                  data-page-id={page.id}
                  data-depth={depth}
                >
                  <button
                    type="button"
                    className="page-item"
                    data-testid={`page-${page.id}`}
                    data-page-id={page.id}
                    data-depth={depth}
                    onClick={() => void openPage(page.id)}
                  >
                    <span aria-hidden="true">▤</span>
                    <span className="page-item-title">{page.title}</span>
                  </button>
                  <span className="page-actions">
                    <button
                      type="button"
                      className="page-action"
                      title={t('Rename page')}
                      aria-label={t('Rename {title}', { title: page.title })}
                      data-testid={`rename-page-${page.id}`}
                      onClick={() => {
                        cancelRenameRef.current = false;
                        setConfirmDeletePageId(null);
                        setRenameDraft(page.title);
                        setRenamingPageId(page.id);
                      }}
                    >
                      ✎
                    </button>
                    {state.pages.length > 1 ? (
                      <button
                        type="button"
                        className="page-action danger"
                        title={t('Delete page')}
                        aria-label={t('Delete {title}', { title: page.title })}
                        data-testid={`delete-page-${page.id}`}
                        onClick={() => {
                          setRenamingPageId(null);
                          setConfirmDeletePageId(page.id);
                        }}
                      >
                        ×
                      </button>
                    ) : null}
                  </span>
                </div>
                <div className="page-organize">
                  <button
                    type="button"
                    className="page-order-btn"
                    data-testid={`move-page-up-${page.id}`}
                    disabled={siblingIndex === 0}
                    title={t('Move {title} up', { title: page.title })}
                    aria-label={t('Move {title} up', { title: page.title })}
                    onClick={() => void handleMovePage(page.id, 'up')}
                  >
                    ↑
                  </button>
                  <select
                    className="page-parent-select"
                    data-testid={`move-page-parent-${page.id}`}
                    aria-label={t('Parent page for {title}', { title: page.title })}
                    value={page.parentId ?? ''}
                    onChange={(event) => void handleSetPageParent(page.id, event.target.value || null)}
                  >
                    <option value="">{t('Top level')}</option>
                    {parentTargets.map((target) => (
                      <option key={target.id} value={target.id}>
                        {target.title}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="page-order-btn"
                    data-testid={`move-page-down-${page.id}`}
                    disabled={siblingIndex === siblingCount - 1}
                    title={t('Move {title} down', { title: page.title })}
                    aria-label={t('Move {title} down', { title: page.title })}
                    onClick={() => void handleMovePage(page.id, 'down')}
                  >
                    ↓
                  </button>
                </div>
              </div>
            );
          })}
          <button type="button" className="nav-item nav-new" data-testid="new-page" onClick={() => void handleNewPage()}>
            <span aria-hidden="true">＋</span> {t('New page')}
          </button>
        </div>

        <div className="trash-section">
          <button
            type="button"
            className={`trash-toggle${trashOpen ? ' is-open' : ''}`}
            data-testid="trash-toggle"
            aria-expanded={trashOpen}
            aria-controls="trash-panel"
            onClick={handleToggleTrash}
          >
            <span className="trash-toggle-label">
              <span aria-hidden="true">🗑</span> {t('Trash')}
            </span>
            <span className="trash-count" data-testid="trash-count">
              {trash.length}
            </span>
            <span className="trash-chevron" aria-hidden="true">
              {trashOpen ? '▾' : '▸'}
            </span>
          </button>
          {trashOpen ? (
            <div className="trash-panel" id="trash-panel" data-testid="trash-panel">
              {trashLoading ? (
                <p className="trash-note" data-testid="trash-loading">
                  {t('Loading trash…')}
                </p>
              ) : trashError ? (
                <div className="trash-error" data-testid="trash-error" role="alert">
                  <span>{t('Could not load trash: {error}', { error: tc(trashError) })}</span>
                  <button
                    type="button"
                    className="btn-small"
                    data-testid="trash-retry"
                    onClick={() => void refreshTrash()}
                  >
                    {t('Retry')}
                  </button>
                </div>
              ) : trash.length === 0 ? (
                <p className="trash-note" data-testid="trash-empty">
                  {t('Trash is empty.')}
                </p>
              ) : (
                trash.map((entry) => (
                  <div
                    key={entry.pageId}
                    className="trash-entry"
                    data-testid={`trash-entry-${entry.pageId}`}
                    data-page-id={entry.pageId}
                  >
                    <div className="trash-entry-info">
                      <span className="trash-entry-title" title={entry.title}>
                        {entry.title}
                      </span>
                      <time className="trash-entry-time" dateTime={entry.deletedAt}>
                        {t('Deleted {time}', { time: formatDeletedAt(entry.deletedAt, language) })}
                      </time>
                    </div>
                    <div className="trash-entry-actions">
                      <button
                        type="button"
                        className="btn-small"
                        data-testid={`trash-restore-${entry.pageId}`}
                        onClick={() => void handleRestoreTrashPage(entry.pageId)}
                      >
                        {t('Restore')}
                      </button>
                      <button
                        type="button"
                        className="btn-small danger"
                        data-testid={`trash-purge-${entry.pageId}`}
                        onClick={() => void handlePurgeTrashPage(entry.pageId)}
                      >
                        {t('Delete forever')}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : null}
        </div>

        <div className="side-section">{t('Tags')}</div>
        <div className="tag-list">
          {state.tags.map((tag) => {
            const appearance = tagAppearance(tag);
            return (
              <button
                key={tag.name}
                type="button"
                className={`side-tag${view !== 'doc' && activeSchema?.name === tag.name ? ' is-current' : ''}`}
                data-testid={`side-tag-${tag.name}`}
                data-color={appearance.color}
                data-icon={appearance.icon}
                onClick={() => {
                  setDataTag(tag.name);
                  setView('table');
                }}
              >
                <span className="mini-tag tag-tint" data-color={appearance.color}>
                  #{tag.name}
                </span>
                <span className="side-count">{tagCounts.get(tag.name) ?? 0}</span>
              </button>
            );
          })}
        </div>

        <div className="side-spacer" />
        <div className="side-foot">
          <span className="local-dot" aria-hidden="true" />
          <div>
            <div>{t('Local SQLite file · offline')}</div>
            <div className="side-path" title={state.path} data-testid="notebook-path">
              {state.path.split(/[\\/]/).pop()}
            </div>
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="view-tabs" role="tablist" aria-label={t('Views')}>
            <button type="button" role="tab" className="view-tab" data-testid="view-doc" aria-selected={view === 'doc'} onClick={() => setView('doc')}>
              {t('Document')}
            </button>
            <button type="button" role="tab" className="view-tab" data-testid="view-table" aria-selected={view === 'table'} onClick={() => setView('table')}>
              {t('Table')}
            </button>
            <button type="button" role="tab" className="view-tab" data-testid="view-board" aria-selected={view === 'board'} onClick={() => setView('board')}>
              {t('Board')}
            </button>
            <button type="button" role="tab" className="view-tab" data-testid="view-calendar" aria-selected={view === 'calendar'} onClick={() => setView('calendar')}>
              {t('Calendar')}
            </button>
            <button type="button" role="tab" className="view-tab" data-testid="view-gallery" aria-selected={view === 'gallery'} onClick={() => setView('gallery')}>
              {t('Gallery')}
            </button>
          </div>
          <div className="topbar-right">
            <span className={`save-status ${saveStatus}`} data-testid="save-status" data-state={saveStatus}>
              {saveStatus === 'saved' ? t('Saved') : saveStatus === 'saving' ? t('Saving…') : t('Save failed')}
            </span>
            <button type="button" className="top-btn" data-testid="sync-button" onClick={() => setSyncOpen(true)}>
              {t('Sync')}
              {syncConflict ? (
                <span className="sync-alert-dot" aria-label={t('Sync conflict')} />
              ) : syncConfig?.configured ? (
                <span className="sync-on-dot" aria-label={t('Sync enabled')} />
              ) : null}
            </button>
            <button type="button" className="top-btn" data-testid="update-open-button" onClick={() => setUpdateOpen(true)}>
              {t('Updates')}
              {updateStatus?.enabled && (updateStatus.state === 'available' || updateStatus.state === 'downloaded') ? (
                <span
                  className="update-dot"
                  aria-label={t(updateStatus.state === 'downloaded' ? 'Update downloaded' : 'Update available')}
                />
              ) : null}
            </button>
            <button type="button" className="top-btn" data-testid="export-button" onClick={() => void handleExport()}>
              {t('Export MD + JSON')}
            </button>
            <button type="button" className="top-btn" data-testid="import-button" onClick={() => setImportOpen(true)}>
              {t('Import')}
            </button>
            <button type="button" className="top-btn" data-testid="connections-button" onClick={() => setConnectionsOpen(true)}>
              {t('Connections')}
            </button>
            <button type="button" className="top-btn" data-testid="history-button" onClick={() => setHistoryOpen(true)}>
              {t('History')}
              {pendingCount > 0 ? (
                <span className="pending-badge" data-testid="pending-badge">
                  {pendingCount}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              className="top-btn"
              data-testid="settings-button"
              aria-label={t('Open settings')}
              onClick={() => setSettingsOpen(true)}
            >
              <span aria-hidden="true">⚙</span> {t('Settings')}
            </button>
          </div>
        </header>

        {syncConflict ? (
          <div className="sync-banner" role="alert" data-testid="sync-conflict-banner">
            <span>{t('Sync needs attention: {message}', { message: tc(syncConflict.message) })}</span>
            <span className="sync-banner-actions">
              <button type="button" className="btn-small primary" data-testid="sync-banner-open" onClick={() => setSyncOpen(true)}>
                {t('Open Sync')}
              </button>
            </span>
          </div>
        ) : null}

        <div className="stage">
          {view === 'doc' ? (
            <div className="doc-wrap" data-testid="document-view">
              {pageData ? (
                <article className="doc">
                  <div className="crumb">{t('Notebook › {title}', { title: pageData.page.title })}</div>
                  <div className="title-row">
                    <h1 data-testid="page-title">{pageData.page.title}</h1>
                    <span className="tag tag-day">{t('Today')}</span>
                    <button
                      type="button"
                      className={`comments-toggle${commentsOpen ? ' is-open' : ''}`}
                      data-testid="comments-toggle"
                      aria-expanded={commentsOpen}
                      aria-controls="comments-panel"
                      onClick={() => setCommentsOpen((open) => !open)}
                    >
                      <span aria-hidden="true">💬</span> {t('Comments')}
                      <span className="comments-count" data-testid="comments-count">
                        {activeComments.length}
                      </span>
                    </button>
                  </div>
                  {commentsOpen ? (
                    <CommentsPanel
                      key={pageData.page.id}
                      pageId={pageData.page.id}
                      comments={activeComments}
                      onAdd={handleAddComment}
                      onClose={() => setCommentsOpen(false)}
                    />
                  ) : null}
                  <p className="editor-hint">
                    {t('Enter new block · Tab indent · Shift+Tab outdent · type #book or #task at the end of a block to make it an entity · type @ to mention a page or entity · start a block with > for a quote, ``` for code, or --- for a divider')}
                  </p>
                  <EditorContext.Provider value={editorContext}>
                    <BlockEditor
                      key={`${activePageId}:${editorReload}`}
                      initialBlocks={pageData.blocks as EditorBlock[]}
                      onChange={handleEditorChange}
                    />
                    <PageLinksPanel
                      pageId={pageData.page.id}
                      refreshKey={state}
                      onOpenBacklink={handleOpenBacklink}
                    />
                  </EditorContext.Provider>
                </article>
              ) : (
                <p className="empty-note">{t('Loading page…')}</p>
              )}
            </div>
          ) : null}

          {view === 'table' && activeSchema ? (
            <div className="data-wrap">
              <TableView
                key={activeSchema.name}
                entities={activeEntities}
                schema={activeSchema}
                tags={state.tags}
                savedViews={state.savedViews}
                onCreateSavedView={handleCreateSavedView}
                onDeleteSavedView={handleDeleteSavedView}
                entityLookup={entityMap}
                onOpenEntity={(entityId) => setDialogEntityId(entityId)}
                onOpenTagSettings={() => setTagSettingsTag(activeSchema.name)}
                onPatchField={async (entityId, field, value) => {
                  await patchEntity(entityId, { [field]: value });
                }}
                onBulkUpdateField={handleBulkUpdateField}
                onBulkSetTag={handleBulkSetTag}
                onBulkDelete={handleBulkDelete}
                onError={(message) => showToast('Update failed: {error}', { error: message })}
              />
            </div>
          ) : null}

          {view === 'board' && activeSchema ? (
            <div className="data-wrap">
              <BoardView
                key={activeSchema.name}
                entities={activeEntities}
                schema={activeSchema}
                savedViews={state.savedViews}
                onCreateSavedView={handleCreateSavedView}
                onDeleteSavedView={handleDeleteSavedView}
                entityLookup={entityMap}
                onOpenEntity={(entityId) => setDialogEntityId(entityId)}
                onOpenTagSettings={() => setTagSettingsTag(activeSchema.name)}
              />
            </div>
          ) : null}

          {view === 'calendar' && activeSchema ? (
            <div className="data-wrap">
              <CalendarView
                key={activeSchema.name}
                entities={activeEntities}
                schema={activeSchema}
                onOpenEntity={(entityId) => setDialogEntityId(entityId)}
                onOpenTagSettings={() => setTagSettingsTag(activeSchema.name)}
              />
            </div>
          ) : null}

          {view === 'gallery' && activeSchema ? (
            <div className="data-wrap">
              <GalleryView
                key={activeSchema.name}
                entities={activeEntities}
                schema={activeSchema}
                entityLookup={entityMap}
                onOpenEntity={(entityId) => setDialogEntityId(entityId)}
                onOpenTagSettings={() => setTagSettingsTag(activeSchema.name)}
              />
            </div>
          ) : null}
        </div>
      </div>

      {historyOpen ? (
        <HistoryDrawer
          ops={state.ops}
          tags={state.tags}
          entities={state.entities}
          pages={state.pages}
          versions={versions}
          onClose={() => setHistoryOpen(false)}
          onApprove={(id) => void handleApprove(id)}
          onReject={(id) => void handleReject(id)}
          onUndo={(id) => void handleUndo(id)}
          onRedo={(id) => void handleRedo(id)}
          onApproveAll={(ids) => void handleApproveAll(ids)}
          onRejectAll={(ids) => void handleRejectAll(ids)}
          onSaveVersion={handleSaveVersion}
          onRestoreVersion={handleRestoreVersion}
          onDeleteVersion={handleDeleteVersion}
        />
      ) : null}

      {settingsOpen ? <SettingsDialog onClose={() => setSettingsOpen(false)} /> : null}

      {connectionsOpen ? (
        <ConnectionsDrawer
          connections={state.connections}
          info={info}
          onClose={() => setConnectionsOpen(false)}
          onCreate={handleCreateConnection}
          onSetPolicy={handleSetConnectionPolicy}
          onDelete={handleDeleteConnection}
          onGenerateToken={handleGenerateConnectionToken}
          onRevokeToken={handleRevokeConnectionToken}
        />
      ) : null}

      {updateOpen && updateStatus ? (
        <UpdatesDrawer
          status={updateStatus}
          onClose={() => setUpdateOpen(false)}
          onCheck={() => void handleCheckForUpdates()}
          onDownload={() => void handleDownloadUpdate()}
          onInstall={() => void handleInstallUpdate()}
        />
      ) : null}

      {syncOpen ? (
        <SyncDrawer
          config={syncConfig}
          syncIntervalMs={info?.syncIntervalMs ?? 15000}
          liveStatus={watchStatus}
          conflict={syncConflict?.conflict ?? null}
          onClose={() => setSyncOpen(false)}
          onConfigure={handleConfigureSync}
          onDisable={handleDisableSync}
          onSync={handleSyncNow}
          onResolve={async (resolutions) => handleSyncNow(undefined, resolutions)}
          onPrune={handlePruneRemoteRevisions}
          onSetAutoSync={handleSetAutoSync}
        />
      ) : null}

      {importOpen ? (
        <ImportDialog
          tags={state.tags}
          defaultTag={activeSchema?.name ?? state.tags[0]?.name ?? ''}
          onClose={() => setImportOpen(false)}
          onImported={handleImported}
        />
      ) : null}

      {dialogEntity && dialogSchema ? (
        <FieldDialog
          key={dialogEntity.id}
          entity={dialogEntity}
          schema={dialogSchema}
          tags={state.tags}
          entities={state.entities}
          onClose={() => setDialogEntityId(null)}
          onSave={async (patch) => {
            await patchEntity(dialogEntity.id, patch);
          }}
          onChangeTag={async (newTag) => {
            await handleSetBlockTag(dialogEntity.id, newTag);
          }}
        />
      ) : null}

      {tagSettingsSchema ? (
        <TagSettingsDialog
          schema={tagSettingsSchema}
          tags={state.tags}
          onClose={() => setTagSettingsTag(null)}
          onSave={async (fields) => {
            const res = await window.endpaper.updateTagSchema(tagSettingsSchema.name, fields);
            applyState(res.state);
            setTagSettingsTag(null);
          }}
          onRename={(newName) => handleRenameTag(tagSettingsSchema.name, newName)}
          onUpdateMeta={(meta) => handleUpdateTagMeta(tagSettingsSchema.name, meta)}
          onDelete={() => handleDeleteTag(tagSettingsSchema.name)}
        />
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="toast">
          {t(
            toast.template,
            toast.vars
              ? Object.fromEntries(
                  Object.entries(toast.vars).map(([key, value]) => [
                    key,
                    typeof value === 'string' ? tc(value) : value,
                  ]),
                )
              : undefined,
          )}
        </div>
      ) : null}
    </div>
  );
}

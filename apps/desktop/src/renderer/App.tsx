import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Backlink, BlockInput, ConnectionPolicy, EditorBlock, NotebookState, SearchHit, SyncConfigInput, SyncConfigView, SyncResult, TagSchema } from '@endpaper/core';
import type { AppInfo, PagePayload } from '../preload/index';
import { BoardView } from './components/BoardView';
import { ConnectionsDrawer } from './components/ConnectionsDrawer';
import { FieldDialog } from './components/FieldDialog';
import { GlobalSearch } from './components/GlobalSearch';
import { HistoryDrawer } from './components/HistoryDrawer';
import { PageLinksPanel } from './components/PageLinksPanel';
import { TableView } from './components/TableView';
import { TagSettingsDialog } from './components/TagSettingsDialog';
import { SyncDrawer } from './components/SyncDrawer';
import { BlockEditor } from './editor/BlockEditor';
import { EditorContext, type EditorContextValue } from './editor/EditorContext';
import { useI18n, type Language } from './i18n';

type View = 'doc' | 'table' | 'board';
type SaveStatus = 'saved' | 'saving' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function LanguageSelect() {
  const { language, setLanguage, t } = useI18n();
  return (
    <select
      className="language-select"
      data-testid="language-select"
      aria-label={t('Language')}
      value={language}
      onChange={(event) => setLanguage(event.target.value as Language)}
    >
      <option value="en">English</option>
      <option value="zh">简体中文</option>
    </select>
  );
}

export function App() {
  const { t } = useI18n();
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
  const [dialogEntityId, setDialogEntityId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncConfig, setSyncConfig] = useState<SyncConfigView | null>(null);
  const [syncConflict, setSyncConflict] = useState<string | null>(null);
  const [tagSettingsTag, setTagSettingsTag] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [toast, setToast] = useState<string | null>(null);
  const [bootError, setBootError] = useState('');
  const [ready, setReady] = useState(false);

  const activePageIdRef = useRef<string | null>(null);
  const lastRevisionRef = useRef(0);
  const pendingSaveRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRenameRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const autoSyncBlockedRef = useRef(false);
  const conflictNotifiedRef = useRef<string | null>(null);
  const scrollRequestRef = useRef(0);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 9000);
  }, []);

  const applyState = useCallback((next: NotebookState) => {
    setState(next);
    lastRevisionRef.current = next.revision;
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [st, appInfo, syncCfg] = await Promise.all([
          window.endpaper.getState(),
          window.endpaper.getInfo(),
          window.endpaper.getSyncConfig(),
        ]);
        if (cancelled) return;
        applyState(st);
        setInfo(appInfo);
        setSyncConfig(syncCfg);
        const firstPage = st.pages[0];
        if (firstPage) {
          const payload = await window.endpaper.getPage(firstPage.id);
          if (cancelled) return;
          setActivePageId(payload.page.id);
          activePageIdRef.current = payload.page.id;
          setPageData(payload);
        }
        setReady(true);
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
            pendingSaveRef.current = false;
            setSaveStatus('saved');
          }
        } catch (error) {
          pendingSaveRef.current = false;
          setSaveStatus('error');
          showToast(t('Save failed: {error}', { error: errorText(error) }));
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

  // Poll for writes made by the MCP server (or another process) and refresh the UI.
  useEffect(() => {
    const timer = setInterval(async () => {
      if (pendingSaveRef.current || saveTimerRef.current) return;
      try {
        const revision = await window.endpaper.getRevision();
        if (revision > lastRevisionRef.current) {
          const st = await window.endpaper.getState();
          applyState(st);
          const pageId = activePageIdRef.current ?? st.pages[0]?.id ?? null;
          if (pageId) {
            const payload = await window.endpaper.getPage(pageId);
            if (pageId === activePageIdRef.current) {
              setPageData(payload);
              setEditorReload((n) => n + 1);
            }
          }
        }
      } catch {
        // transient polling errors are ignored; the next tick retries
      }
    }, 700);
    return () => clearInterval(timer);
  }, [applyState]);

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
        showToast(t('Could not open search result: {error}', { error: errorText(error) }));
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
        showToast(t('Could not open link: {error}', { error: errorText(error) }));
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
          showToast(t('This page no longer exists.'));
          return;
        }
        void openPage(id).catch((error) =>
          showToast(t('Could not open link: {error}', { error: errorText(error) })),
        );
        return;
      }
      const entity = state?.entities.find((candidate) => candidate.id === id);
      if (!entity?.pageId) {
        showToast(t('This entity no longer exists.'));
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
      showToast(t('Could not create a page: {error}', { error: errorText(error) }));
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
        showToast(t('Rename failed: {error}', { error: errorText(error) }));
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
        setConfirmDeletePageId(null);
        if (activePageIdRef.current === pageId) {
          const next = res.state.pages[0];
          if (next) {
            const payload = await window.endpaper.getPage(next.id);
            activePageIdRef.current = next.id;
            setActivePageId(next.id);
            setPageData(payload);
            setEditorReload((n) => n + 1);
          }
        }
      } catch (error) {
        showToast(t('Delete failed: {error}', { error: errorText(error) }));
      }
    },
    [applyState, showToast, t],
  );

  const afterOpChange = useCallback(
    async (res: { state: NotebookState }) => {
      applyState(res.state);
      const pageId = activePageIdRef.current;
      if (pageId) await reloadPage(pageId, true);
    },
    [applyState, reloadPage],
  );

  const handleApprove = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.approveOp(id));
      } catch (error) {
        showToast(t('Approve failed: {error}', { error: errorText(error) }));
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleReject = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.rejectOp(id));
      } catch (error) {
        showToast(t('Reject failed: {error}', { error: errorText(error) }));
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleUndo = useCallback(
    async (id: number) => {
      try {
        await afterOpChange(await window.endpaper.undoOp(id));
      } catch (error) {
        showToast(t('Undo failed: {error}', { error: errorText(error) }));
      }
    },
    [afterOpChange, showToast, t],
  );

  const handleApproveAll = useCallback(
    async (ids: number[]) => {
      try {
        let last: { state: NotebookState } | null = null;
        for (const id of ids) last = await window.endpaper.approveOp(id);
        if (last) await afterOpChange(last);
      } catch (error) {
        showToast(t('Approve failed: {error}', { error: errorText(error) }));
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
        showToast(t('Reject failed: {error}', { error: errorText(error) }));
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

  const handleExport = useCallback(async () => {
    try {
      const res = await window.endpaper.exportNotebook();
      applyState(res.state);
      showToast(
        t('Exported Markdown and JSON:\n{markdownPath}\n{jsonPath}', {
          markdownPath: res.files.markdownPath,
          jsonPath: res.files.jsonPath,
        }),
      );
    } catch (error) {
      showToast(t('Export failed: {error}', { error: errorText(error) }));
    }
  }, [applyState, showToast, t]);

  const handleConfigureSync = useCallback(
    async (input: SyncConfigInput) => {
      const res = await window.endpaper.configureSync(input);
      applyState(res.state);
      setSyncConfig(res.config);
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
    autoSyncBlockedRef.current = false;
    conflictNotifiedRef.current = null;
    setSyncConflict(null);
  }, [applyState]);

  const reloadAfterSync = useCallback(
    async (nextState: NotebookState) => {
      applyState(nextState);
      const current = activePageIdRef.current;
      const pageId = current && nextState.pages.some((page) => page.id === current) ? current : nextState.pages[0]?.id ?? null;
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
    async (force?: 'push' | 'pull'): Promise<SyncResult> => {
      if (pendingSaveRef.current || saveTimerRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 450));
      }
      syncInFlightRef.current = true;
      try {
        const res = await window.endpaper.syncNow(force ? { force } : {});
        setSyncConfig(res.config);
        if (res.result.action === 'conflict') {
          autoSyncBlockedRef.current = true;
          conflictNotifiedRef.current = res.result.message;
          setSyncConflict(res.result.message);
        } else {
          autoSyncBlockedRef.current = false;
          conflictNotifiedRef.current = null;
          setSyncConflict(null);
        }
        await reloadAfterSync(res.state);
        return res.result;
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [reloadAfterSync],
  );

  const handleSetAutoSync = useCallback(async (enabled: boolean) => {
    const res = await window.endpaper.setSyncAutoSync(enabled);
    setSyncConfig(res.config);
    if (enabled) autoSyncBlockedRef.current = false;
  }, []);

  const activeSchema: TagSchema | null = useMemo(() => {
    if (!state) return null;
    return state.tags.find((tag) => tag.name === dataTag) ?? state.tags[0] ?? null;
  }, [state, dataTag]);
  const activeEntities = useMemo(
    () => (activeSchema && state ? state.entities.filter((entity) => entity.tag === activeSchema.name) : []),
    [state, activeSchema],
  );
  const entityMap = useMemo(() => new Map((state?.entities ?? []).map((entity) => [entity.id, entity])), [state]);
  const dialogEntity = dialogEntityId ? state?.entities.find((entity) => entity.id === dialogEntityId) ?? null : null;
  const dialogSchema = dialogEntity ? state?.tags.find((tag) => tag.name === dialogEntity.tag) ?? null : null;
  const tagSettingsSchema = tagSettingsTag ? state?.tags.find((tag) => tag.name === tagSettingsTag) ?? null : null;
  const pendingCount = state ? state.ops.filter((op) => op.status === 'pending').length : 0;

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
          showToast(t('Update failed: {error}', { error: errorText(error) })),
        );
      },
      onOpenMention: handleOpenMention,
    }),
    [entityMap, state?.tags, state?.pages, activePageId, patchEntity, showToast, t, handleOpenMention],
  );

  useEffect(() => {
    if (!syncConfig?.configured || syncConfig.autoSync === false) return;
    const interval = Math.max(250, info?.syncIntervalMs ?? 15000);
    const timer = setInterval(async () => {
      if (syncInFlightRef.current || autoSyncBlockedRef.current) return;
      if (pendingSaveRef.current || saveTimerRef.current) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('input, select, textarea, .endpaper-editor')) return;
      syncInFlightRef.current = true;
      try {
        const res = await window.endpaper.syncNow({});
        setSyncConfig(res.config);
        if (res.result.action === 'conflict') {
          autoSyncBlockedRef.current = true;
          setSyncConflict(res.result.message);
          if (conflictNotifiedRef.current !== res.result.message) {
            conflictNotifiedRef.current = res.result.message;
            showToast(t('Sync conflict: {message}', { message: res.result.message }));
          }
        } else if (res.result.action === 'pulled' || res.result.action === 'pushed') {
          autoSyncBlockedRef.current = false;
          conflictNotifiedRef.current = null;
          setSyncConflict(null);
          await reloadAfterSync(res.state);
        }
      } catch {
        // Auto-sync retries on the next tick and stays quiet on transient errors.
      } finally {
        syncInFlightRef.current = false;
      }
    }, interval);
    return () => clearInterval(timer);
  }, [syncConfig?.configured, syncConfig?.autoSync, info?.syncIntervalMs, reloadAfterSync, showToast, t]);

  if (bootError) {
    return (
      <div className="boot-screen" data-testid="boot-error">
        <h1>{t('Endpaper could not open this notebook')}</h1>
        <pre>{bootError}</pre>
        <LanguageSelect />
      </div>
    );
  }

  if (!ready || !state) {
    return (
      <div className="boot-screen" data-testid="loading">
        <span>{t('Opening notebook…')}</span>
        <LanguageSelect />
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
        <GlobalSearch onOpenHit={(hit) => void handleSearchHit(hit)} />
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
          {state.pages.map((page) => {
            if (renamingPageId === page.id) {
              return (
                <div key={page.id} className="page-row is-editing">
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
              );
            }
            if (confirmDeletePageId === page.id) {
              return (
                <div key={page.id} className="page-row is-confirming" data-testid={`delete-row-${page.id}`}>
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
              );
            }
            return (
              <div key={page.id} className={`page-row${page.id === activePageId ? ' is-current' : ''}`}>
                <button
                  type="button"
                  className="page-item"
                  data-testid={`page-${page.id}`}
                  data-page-id={page.id}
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
            );
          })}
          <button type="button" className="nav-item nav-new" data-testid="new-page" onClick={() => void handleNewPage()}>
            <span aria-hidden="true">＋</span> {t('New page')}
          </button>
        </div>

        <div className="side-section">{t('Tags')}</div>
        <div className="tag-list">
          {state.tags.map((tag) => (
            <button
              key={tag.name}
              type="button"
              className={`side-tag${view !== 'doc' && activeSchema?.name === tag.name ? ' is-current' : ''}`}
              data-testid={`side-tag-${tag.name}`}
              onClick={() => {
                setDataTag(tag.name);
                setView('table');
              }}
            >
              <span className={`mini-tag tag-${tag.name}`}>#{tag.name}</span>
              <span className="side-count">{tagCounts.get(tag.name) ?? 0}</span>
            </button>
          ))}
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
            <button type="button" className="top-btn" data-testid="export-button" onClick={() => void handleExport()}>
              {t('Export MD + JSON')}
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
            <LanguageSelect />
          </div>
        </header>

        {syncConflict ? (
          <div className="sync-banner" role="alert" data-testid="sync-conflict-banner">
            <span>{t('Sync needs attention: {message}', { message: syncConflict })}</span>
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
                  </div>
                  <p className="editor-hint">
                    {t('Enter new block · Tab indent · Shift+Tab outdent · type #book or #task at the end of a block to make it an entity · type @ to mention a page or entity')}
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
                notebookPath={state.path}
                entities={activeEntities}
                schema={activeSchema}
                onOpenTagSettings={() => setTagSettingsTag(activeSchema.name)}
                onPatchField={async (entityId, field, value) => {
                  await patchEntity(entityId, { [field]: value });
                }}
                onError={(message) => showToast(t('Update failed: {error}', { error: message }))}
              />
            </div>
          ) : null}

          {view === 'board' && activeSchema ? (
            <div className="data-wrap">
              <BoardView
                key={activeSchema.name}
                notebookPath={state.path}
                entities={activeEntities}
                schema={activeSchema}
                onOpenTagSettings={() => setTagSettingsTag(activeSchema.name)}
              />
            </div>
          ) : null}
        </div>
      </div>

      {historyOpen ? (
        <HistoryDrawer
          ops={state.ops}
          onClose={() => setHistoryOpen(false)}
          onApprove={(id) => void handleApprove(id)}
          onReject={(id) => void handleReject(id)}
          onUndo={(id) => void handleUndo(id)}
          onApproveAll={(ids) => void handleApproveAll(ids)}
          onRejectAll={(ids) => void handleRejectAll(ids)}
        />
      ) : null}

      {connectionsOpen ? (
        <ConnectionsDrawer
          connections={state.connections}
          info={info}
          onClose={() => setConnectionsOpen(false)}
          onCreate={handleCreateConnection}
          onSetPolicy={handleSetConnectionPolicy}
          onDelete={handleDeleteConnection}
        />
      ) : null}

      {syncOpen ? (
        <SyncDrawer
          config={syncConfig}
          syncIntervalMs={info?.syncIntervalMs ?? 15000}
          onClose={() => setSyncOpen(false)}
          onConfigure={handleConfigureSync}
          onDisable={handleDisableSync}
          onSync={handleSyncNow}
          onSetAutoSync={handleSetAutoSync}
        />
      ) : null}

      {dialogEntity && dialogSchema ? (
        <FieldDialog
          key={dialogEntity.id}
          entity={dialogEntity}
          schema={dialogSchema}
          onClose={() => setDialogEntityId(null)}
          onSave={async (patch) => {
            await patchEntity(dialogEntity.id, patch);
          }}
        />
      ) : null}

      {tagSettingsSchema ? (
        <TagSettingsDialog
          key={tagSettingsSchema.name}
          schema={tagSettingsSchema}
          onClose={() => setTagSettingsTag(null)}
          onSave={async (fields) => {
            const res = await window.endpaper.updateTagSchema(tagSettingsSchema.name, fields);
            applyState(res.state);
            setTagSettingsTag(null);
          }}
        />
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="toast">
          {toast}
        </div>
      ) : null}
    </div>
  );
}

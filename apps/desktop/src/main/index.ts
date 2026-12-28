import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron';
import {
  MAX_ATTACHMENT_BYTES,
  Notebook,
  isValidAttachmentBlobId,
  normalizeLinkUrl,
  parseAttachment,
  watchSyncRevisions,
  type AttachmentSpec,
  type BlockInput,
  type ConnectionPolicy,
  type CsvImportInput,
  type MergeConflictChoice,
  type SyncConfigInput,
  type SyncNowOptions,
  type SyncWatchHandle,
  type SyncWatchStatus,
  type SyncWatchTarget,
  type TagMeta,
} from '@endpaper/core';
import {
  AttachmentTempFiles,
  newAttachmentTempPath,
  newAttachmentUploadPath,
  resolveAttachmentTempDir,
  resolveAttachmentTempTtlMs,
} from './attachment-temp';
import { UpdateService } from './update';

const requestedUserDataDir = process.env.ENDPAPER_USER_DATA_DIR;
if (requestedUserDataDir) {
  const userDataDir = path.resolve(requestedUserDataDir);
  mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
}

let notebook: Notebook | null = null;
let mainWindow: BrowserWindow | null = null;
let syncWatcher: SyncWatchHandle | null = null;
let updateService: UpdateService | null = null;
let attachmentTemp: AttachmentTempFiles | null = null;

interface AttachmentUpload {
  fileName: string;
  mimeType: string;
  tempPath: string;
  fd: number;
  bytes: number;
}

const attachmentUploads = new Map<string, AttachmentUpload>();

function parseSyncOptions(value: unknown): SyncNowOptions {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid sync options.');
  const record = value as Record<string, unknown>;
  const options: SyncNowOptions = {};
  if (record.force !== undefined) {
    if (record.force !== 'push' && record.force !== 'pull') throw new Error('Invalid sync force option.');
    options.force = record.force;
  }
  if (record.resolutions !== undefined) {
    if (record.resolutions === null || typeof record.resolutions !== 'object' || Array.isArray(record.resolutions)) {
      throw new Error('Invalid sync resolutions.');
    }
    const resolutions: Record<string, MergeConflictChoice> = {};
    for (const [key, choice] of Object.entries(record.resolutions as Record<string, unknown>)) {
      if (choice !== 'local' && choice !== 'remote') throw new Error('Invalid sync resolution choice.');
      resolutions[key] = choice;
    }
    options.resolutions = resolutions;
  }
  return options;
}

function stopSyncWatcher(): void {
  if (!syncWatcher) return;
  try {
    syncWatcher.stop();
  } catch {
    // ignore watcher shutdown errors
  }
  syncWatcher = null;
}

function startSyncWatcher(target: SyncWatchTarget): { started: boolean } {
  stopSyncWatcher();
  syncWatcher = watchSyncRevisions({
    ...target,
    onRevision: (revision) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('endpaper:syncRevision', revision);
    },
    onStatus: (status: SyncWatchStatus) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('endpaper:syncWatchStatus', status);
    },
  });
  return { started: true };
}

function createNotebook(): Notebook {
  if (notebook) return notebook;
  const filePath =
    process.env.ENDPAPER_NOTEBOOK ||
    path.join(app.getPath('documents'), 'Endpaper', 'Notebook.sqlite');
  notebook = Notebook.open(filePath);
  return notebook;
}

function nb(): Notebook {
  if (!notebook) throw new Error('Notebook is not open yet');
  return notebook;
}

function updates(): UpdateService {
  if (!updateService) throw new Error('Update service is not ready yet');
  return updateService;
}

interface AttachmentOpenResult {
  ok: boolean;
  path?: string;
  error?: string;
}

function attachmentTempFiles(): AttachmentTempFiles {
  if (!attachmentTemp) {
    attachmentTemp = new AttachmentTempFiles(resolveAttachmentTempDir(), resolveAttachmentTempTtlMs());
  }
  return attachmentTemp;
}

function discardUpload(uploadId: string): void {
  const session = attachmentUploads.get(uploadId);
  if (!session) return;
  attachmentUploads.delete(uploadId);
  try {
    closeSync(session.fd);
  } catch {
    // descriptor already closed
  }
  try {
    rmSync(session.tempPath, { force: true });
  } catch {
    // staging file already removed
  }
}

function discardAllUploads(): void {
  for (const uploadId of [...attachmentUploads.keys()]) discardUpload(uploadId);
}

async function openAttachment(payload: unknown): Promise<AttachmentOpenResult> {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'Invalid attachment.' };
  try {
    // parseAttachment enforces the exact v1/v2 shape, so unknown fields fail.
    const spec = parseAttachment(JSON.stringify(payload));
    if (!spec) return { ok: false, error: 'Invalid attachment.' };
    const temp = attachmentTempFiles();
    mkdirSync(temp.dir, { recursive: true });
    const filePath = newAttachmentTempPath(temp.dir, spec.fileName);
    if (spec.version === 1) {
      try {
        writeFileSync(filePath, Buffer.from(spec.data, 'base64'));
      } catch (error) {
        try {
          rmSync(filePath, { force: true });
        } catch {
          // no partial file to remove
        }
        throw error;
      }
    } else {
      // Streams stored chunks into the temp file and removes a partial on failure.
      nb().writeAttachmentBlobToFile(spec.blobId, filePath);
    }
    temp.track(filePath);
    if (process.env.ENDPAPER_DISABLE_EXTERNAL_OPEN === '1') return { ok: true, path: filePath };
    const error = await shell.openPath(filePath);
    if (error) return { ok: false, path: filePath, error };
    return { ok: true, path: filePath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

interface LinkOpenResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

/** Open an http or https link in the system browser, never in the app window. */
async function openLink(payload: unknown): Promise<LinkOpenResult> {
  const url = normalizeLinkUrl(payload);
  if (!url) return { ok: false, error: 'Only http and https links can be opened.' };
  if (process.env.ENDPAPER_DISABLE_EXTERNAL_OPEN === '1') return { ok: true, skipped: true };
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function registerIpc(): void {
  ipcMain.handle('endpaper:getState', () => nb().getState());
  ipcMain.handle('endpaper:getPage', (_event, pageId: string) => nb().getPage(pageId));
  ipcMain.handle('endpaper:getPageLinks', (_event, pageId: string) => nb().getPageLinks(pageId));
  ipcMain.handle('endpaper:listComments', (_event, pageId?: string) => {
    if (pageId !== undefined && typeof pageId !== 'string') throw new Error('Invalid page id.');
    return nb().listComments(pageId);
  });
  ipcMain.handle('endpaper:addComment', (_event, pageId: string, body: string) => {
    if (typeof pageId !== 'string' || typeof body !== 'string') throw new Error('Invalid comment.');
    const comment = nb().addComment(pageId, body);
    return { state: nb().getState(), comment };
  });
  ipcMain.handle('endpaper:search', (_event, query: string, limit?: number) => nb().search(query, limit));
  ipcMain.handle('endpaper:savePage', (_event, pageId: string, blocks: BlockInput[]) => {
    nb().savePage(pageId, blocks);
    return { state: nb().getState(), page: nb().getPage(pageId) };
  });
  ipcMain.handle('endpaper:updateEntityFields', (_event, entityId: string, patch: Record<string, unknown>) => {
    const result = nb().updateEntityFields(entityId, patch);
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:setBlockTag', (_event, blockId: string, newTag: string | null) => {
    nb().setBlockTag(blockId, newTag ?? null);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:bulkUpdateField', (_event, entityIds: string[], fieldKey: string, value: unknown) => {
    const result = nb().bulkUpdateField(entityIds, fieldKey, value);
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:bulkSetTag', (_event, entityIds: string[], newTag: string | null) => {
    const result = nb().bulkSetTag(entityIds, newTag ?? null);
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:bulkDeleteEntities', (_event, entityIds: string[]) => {
    const result = nb().bulkDeleteEntities(entityIds);
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:createPage', (_event, title: string, parentPageId?: string | null) => {
    const page = nb().createPage(title, parentPageId ?? null);
    return { state: nb().getState(), page: nb().getPage(page.id) };
  });
  ipcMain.handle('endpaper:renamePage', (_event, pageId: string, title: string) => {
    const page = nb().renamePage(pageId, title);
    return { state: nb().getState(), page: nb().getPage(page.id) };
  });
  ipcMain.handle('endpaper:setPageParent', (_event, pageId: string, parentId: string | null) => {
    const page = nb().setPageParent(pageId, parentId ?? null);
    return { state: nb().getState(), page: nb().getPage(page.id) };
  });
  ipcMain.handle('endpaper:movePage', (_event, pageId: string, direction: 'up' | 'down') => {
    const page = nb().movePage(pageId, direction);
    return { state: nb().getState(), page: nb().getPage(page.id) };
  });
  ipcMain.handle('endpaper:deletePage', (_event, pageId: string) => {
    const removed = nb().deletePage(pageId);
    return { state: nb().getState(), removed, trash: nb().listTrash() };
  });
  ipcMain.handle('endpaper:listTrash', () => nb().listTrash());
  ipcMain.handle('endpaper:restoreTrashPage', (_event, pageId: string) => {
    const page = nb().restoreTrashPage(pageId);
    return { state: nb().getState(), page: nb().getPage(page.id), trash: nb().listTrash() };
  });
  ipcMain.handle('endpaper:purgeTrashPage', (_event, pageId: string) => {
    nb().purgeTrashPage(pageId);
    return { state: nb().getState(), trash: nb().listTrash() };
  });
  ipcMain.handle('endpaper:approveOp', (_event, id: number) => {
    const op = nb().approveOp(id);
    return { state: nb().getState(), op };
  });
  ipcMain.handle('endpaper:rejectOp', (_event, id: number) => {
    const op = nb().rejectOp(id);
    return { state: nb().getState(), op };
  });
  ipcMain.handle('endpaper:undoOp', (_event, id: number) => {
    const op = nb().undoOp(id);
    return { state: nb().getState(), op };
  });
  ipcMain.handle('endpaper:redoOp', (_event, id: number) => {
    const op = nb().redoOp(id);
    return { state: nb().getState(), op };
  });
  ipcMain.handle('endpaper:listVersions', () => nb().listVersions());
  ipcMain.handle('endpaper:saveVersion', (_event, name: string) => {
    if (typeof name !== 'string') throw new Error('Invalid version name.');
    const version = nb().saveVersion(name);
    return { state: nb().getState(), version };
  });
  ipcMain.handle('endpaper:restoreVersion', (_event, id: string) => {
    if (typeof id !== 'string') throw new Error('Invalid version id.');
    const result = nb().restoreVersion(id);
    return { ...result, state: nb().getState() };
  });
  ipcMain.handle('endpaper:deleteVersion', (_event, id: string) => {
    if (typeof id !== 'string') throw new Error('Invalid version id.');
    const version = nb().deleteVersion(id);
    return { state: nb().getState(), version };
  });
  ipcMain.handle('endpaper:createConnection', (_event, name: string, policy: ConnectionPolicy) => {
    nb().createConnection(name, policy);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:setConnectionPolicy', (_event, name: string, policy: ConnectionPolicy) => {
    nb().setConnectionPolicy(name, policy);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:deleteConnection', (_event, name: string) => {
    nb().deleteConnection(name);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:setConnectionToken', (_event, name: string, token?: string) => {
    if (typeof name !== 'string') throw new Error('Invalid connection name.');
    if (token !== undefined && typeof token !== 'string') throw new Error('Invalid connection token.');
    const result = nb().setConnectionToken(name, token);
    return { state: nb().getState(), token: result.token };
  });
  ipcMain.handle('endpaper:clearConnectionToken', (_event, name: string) => {
    if (typeof name !== 'string') throw new Error('Invalid connection name.');
    nb().clearConnectionToken(name);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:updateTagSchema', (_event, tagName: string, fields: unknown) => {
    nb().updateTagSchema(tagName, fields);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:renameTag', (_event, tagName: string, newName: string) => {
    const tag = nb().renameTag(tagName, newName);
    return { state: nb().getState(), tag };
  });
  ipcMain.handle('endpaper:updateTagMeta', (_event, tagName: string, meta: TagMeta) => {
    const tag = nb().updateTagMeta(tagName, meta);
    return { state: nb().getState(), tag };
  });
  ipcMain.handle('endpaper:deleteTag', (_event, tagName: string) => {
    nb().deleteTag(tagName);
    return { state: nb().getState() };
  });
  ipcMain.handle('endpaper:createSavedView', (_event, draft: unknown) => {
    const view = nb().createSavedView(draft);
    return { state: nb().getState(), view };
  });
  ipcMain.handle('endpaper:deleteSavedView', (_event, id: unknown) => {
    const view = nb().deleteSavedView(id);
    return { state: nb().getState(), view };
  });
  ipcMain.handle('endpaper:importSavedViews', (_event, views: unknown) => {
    const result = nb().importSavedViews(views);
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:getSyncConfig', () => nb().getSyncConfig());
  ipcMain.handle('endpaper:configureSync', (_event, input: SyncConfigInput) => {
    const config = nb().configureSync(input);
    stopSyncWatcher();
    return { config, state: nb().getState() };
  });
  ipcMain.handle('endpaper:disableSync', () => {
    stopSyncWatcher();
    const config = nb().disableSync();
    return { config, state: nb().getState() };
  });
  ipcMain.handle('endpaper:startSyncWatch', (_event, input?: unknown) => {
    if (input === undefined || input === null) {
      const state = nb().getSyncStateValues();
      if (!state.serverUrl || !state.notebookId) {
        throw new Error('Sync is not configured. Set the server URL, notebook id, and passphrase first.');
      }
      return startSyncWatcher({
        serverUrl: state.serverUrl,
        notebookId: state.notebookId,
        token: state.token || undefined,
      });
    }
    if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid sync watcher options.');
    const record = input as Record<string, unknown>;
    if (typeof record.serverUrl !== 'string' || typeof record.notebookId !== 'string') {
      throw new Error('Invalid sync watcher options.');
    }
    if (record.token !== undefined && record.token !== null && typeof record.token !== 'string') {
      throw new Error('Invalid sync watcher token.');
    }
    return startSyncWatcher({
      serverUrl: record.serverUrl,
      notebookId: record.notebookId,
      token: typeof record.token === 'string' ? record.token : undefined,
    });
  });
  ipcMain.handle('endpaper:stopSyncWatch', () => {
    stopSyncWatcher();
  });
  ipcMain.handle('endpaper:syncNow', async (_event, options?: unknown) => {
    const result = await nb().syncNow(parseSyncOptions(options));
    try {
      // Old snapshots can still carry inline v1 attachments. Move any that
      // arrived into the blob store with normal append-only ops.
      nb().migrateLegacyAttachments();
    } catch (error) {
      console.error('Legacy attachment migration failed:', error);
    }
    return { result, config: nb().getSyncConfig(), state: nb().getState() };
  });
  ipcMain.handle('endpaper:pruneSyncRevisions', async (_event, keep: unknown) => {
    if (typeof keep !== 'number') throw new Error('Invalid prune request.');
    const result = await nb().pruneRemoteRevisions(keep);
    return { ok: true, result };
  });
  ipcMain.handle('endpaper:setSyncAutoSync', (_event, enabled: boolean) => {
    return { config: nb().setSyncAutoSync(enabled) };
  });
  ipcMain.handle('endpaper:exportNotebook', () => {
    const files = nb().exportToFiles();
    return { state: nb().getState(), files };
  });
  ipcMain.handle('endpaper:importCsv', (_event, payload: CsvImportInput) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid CSV import payload.');
    }
    if (typeof payload.tag !== 'string' || typeof payload.csv !== 'string') {
      throw new Error('Invalid CSV import payload.');
    }
    if (payload.pageTitle !== undefined && typeof payload.pageTitle !== 'string') {
      throw new Error('Invalid CSV import payload.');
    }
    const result = nb().importCsv({
      tag: payload.tag,
      csv: payload.csv,
      pageTitle: payload.pageTitle,
    });
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:importMarkdown', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('Invalid Markdown import payload.');
    const result = nb().importMarkdown(text);
    return { state: nb().getState(), result };
  });
  ipcMain.handle('endpaper:getRevision', () => nb().getRevision());
  ipcMain.handle('endpaper:getChangeStamp', () => nb().getChangeStamp());
  ipcMain.handle('endpaper:importAttachmentFile', async (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid attachment import request.');
    }
    const record = payload as Record<string, unknown>;
    if (typeof record.path !== 'string' || record.path.length === 0) {
      throw new Error('Invalid attachment import request.');
    }
    if (typeof record.fileName !== 'string' || typeof record.mimeType !== 'string') {
      throw new Error('Invalid attachment import request.');
    }
    const spec = await nb().importAttachmentFile(record.path, {
      fileName: record.fileName,
      mimeType: record.mimeType,
    });
    return { spec, state: nb().getState() };
  });
  ipcMain.handle('endpaper:beginAttachmentUpload', (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid attachment import request.');
    }
    const record = payload as Record<string, unknown>;
    if (typeof record.fileName !== 'string' || typeof record.mimeType !== 'string') {
      throw new Error('Invalid attachment import request.');
    }
    const fileName = record.fileName.trim();
    if (fileName.length === 0 || fileName.length > 200) {
      throw new Error('Attachment file name must be 1 to 200 characters.');
    }
    const temp = attachmentTempFiles();
    mkdirSync(temp.dir, { recursive: true });
    const tempPath = newAttachmentUploadPath(temp.dir);
    const fd = openSync(tempPath, 'w');
    const uploadId = randomUUID();
    attachmentUploads.set(uploadId, {
      fileName: record.fileName,
      mimeType: record.mimeType,
      tempPath,
      fd,
      bytes: 0,
    });
    return uploadId;
  });
  ipcMain.handle('endpaper:appendAttachmentUpload', (_event, uploadId: unknown, chunk: unknown) => {
    if (typeof uploadId !== 'string') throw new Error('Invalid attachment upload.');
    const session = attachmentUploads.get(uploadId);
    if (!session) throw new Error('Invalid attachment upload.');
    try {
      if (!(chunk instanceof Uint8Array)) throw new Error('Invalid attachment upload chunk.');
      if (session.bytes + chunk.byteLength > MAX_ATTACHMENT_BYTES) {
        const limitMb = Math.floor(MAX_ATTACHMENT_BYTES / (1024 * 1024));
        throw new Error(`File is too large. The attachment limit is ${limitMb} MB.`);
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        offset += writeSync(session.fd, chunk, offset, chunk.byteLength - offset);
      }
      session.bytes += chunk.byteLength;
      return { bytes: session.bytes };
    } catch (error) {
      discardUpload(uploadId);
      throw error;
    }
  });
  ipcMain.handle('endpaper:finishAttachmentUpload', async (_event, uploadId: unknown) => {
    if (typeof uploadId !== 'string') throw new Error('Invalid attachment upload.');
    const session = attachmentUploads.get(uploadId);
    if (!session) throw new Error('Invalid attachment upload.');
    attachmentUploads.delete(uploadId);
    try {
      closeSync(session.fd);
    } catch {
      // descriptor already closed
    }
    try {
      const spec = await nb().importAttachmentFile(session.tempPath, {
        fileName: session.fileName,
        mimeType: session.mimeType,
      });
      return { spec, state: nb().getState() };
    } finally {
      try {
        rmSync(session.tempPath, { force: true });
      } catch {
        // staging file already removed
      }
    }
  });
  ipcMain.handle('endpaper:cancelAttachmentUpload', (_event, uploadId: unknown) => {
    if (typeof uploadId === 'string') discardUpload(uploadId);
  });
  ipcMain.handle('endpaper:getAttachmentBlobPreview', (_event, blobId: unknown) => {
    if (typeof blobId !== 'string' || !isValidAttachmentBlobId(blobId)) {
      return { ok: false, error: 'Invalid attachment.' };
    }
    try {
      return { ok: true, base64: nb().getAttachmentBlobBase64(blobId) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle('endpaper:openAttachment', (_event, payload: unknown) => openAttachment(payload));
  ipcMain.handle('endpaper:openLink', (_event, url: unknown) => openLink(url));
  ipcMain.handle('endpaper:getInfo', () => {
    const root = path.resolve(__dirname, '../../../..');
    const mcpCliPath = path.join(root, 'packages', 'mcp', 'dist', 'cli.js');
    const rawInterval = Number(process.env.ENDPAPER_SYNC_INTERVAL_MS ?? 15000);
    const syncIntervalMs = Number.isFinite(rawInterval) && rawInterval >= 200 ? Math.floor(rawInterval) : 15000;
    return {
      notebookPath: nb().filePath,
      mcpCliPath,
      mcpExists: app.isPackaged ? true : existsSync(mcpCliPath),
      mcpMode: app.isPackaged ? 'bundled' : 'node',
      mcpExecutable: app.isPackaged ? path.join(process.resourcesPath, 'endpaper-mcp.cmd') : process.execPath,
      syncIntervalMs,
    };
  });
  ipcMain.handle('endpaper:getUpdateStatus', () => updates().getStatus());
  ipcMain.handle('endpaper:checkForUpdates', () => updates().check());
  ipcMain.handle('endpaper:downloadUpdate', () => updates().download());
  ipcMain.handle('endpaper:installUpdate', () => updates().install());
}

async function createWindow(): Promise<void> {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(__dirname, '../../build/icon.png');
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#ffffff',
    title: 'Endpaper',
    icon: existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
    stopSyncWatcher();
    attachmentTemp?.cleanupAll();
    discardAllUploads();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  await mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    createNotebook();
    attachmentTemp = new AttachmentTempFiles(resolveAttachmentTempDir(), resolveAttachmentTempTtlMs());
    try {
      attachmentTemp.cleanupStale();
    } catch {
      // an unreadable temp directory must not block startup
    }
    try {
      const migrated = nb().migrateLegacyAttachments();
      if (migrated.migrated > 0) {
        console.error(`Migrated ${migrated.migrated} legacy inline attachment(s) to the blob store.`);
      }
    } catch (error) {
      console.error('Legacy attachment migration failed:', error);
    }
    updateService = new UpdateService({
      isPackaged: app.isPackaged,
      currentVersion: app.getVersion(),
      env: process.env,
      onStatusChange: (status) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('endpaper:updateStatus', status);
        }
      },
    });
    registerIpc();
    await createWindow();
    updateService.start();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    stopSyncWatcher();
    attachmentTemp?.cleanupAll();
    discardAllUploads();
    try {
      notebook?.close();
    } catch {
      // ignore close errors on shutdown
    }
    notebook = null;
  });
}

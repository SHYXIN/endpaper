import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  AttachmentSpec,
  AttachmentSpecV2,
  BlockInput,
  BulkWriteResult,
  Comment,
  ConnectionPolicy,
  CsvImportInput,
  ExportResult,
  ImportResult,
  NotebookChangeStamp,
  NotebookState,
  OpRecord,
  PageInfo,
  PageLinks,
  PruneRevisionsResult,
  SavedView,
  SavedViewImportResult,
  SavedViewInput,
  SearchHit,
  SyncConfigInput,
  SyncConfigView,
  SyncNowOptions,
  SyncResult,
  SyncWatchStatus,
  SyncWatchTarget,
  TagMeta,
  TagSchema,
  TrashEntry,
  VersionInfo,
  WriteResult,
} from '@endpaper/core';
import type { UpdateStatus } from '../shared/update';

export interface PagePayload {
  page: PageInfo;
  blocks: import('@endpaper/core').EditorBlock[];
}

export interface AppInfo {
  notebookPath: string;
  mcpCliPath: string;
  mcpExists: boolean;
  mcpMode: 'node' | 'bundled';
  mcpExecutable: string;
  syncIntervalMs: number;
}

export interface OpenAttachmentResult {
  ok: boolean;
  path?: string;
  error?: string;
}

export interface AttachmentImportResult {
  spec: AttachmentSpecV2;
  state: NotebookState;
}

export interface OpenLinkResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

const api = {
  getState: (): Promise<NotebookState> => ipcRenderer.invoke('endpaper:getState'),
  getPage: (pageId: string): Promise<PagePayload> => ipcRenderer.invoke('endpaper:getPage', pageId),
  getPageLinks: (pageId: string): Promise<PageLinks> => ipcRenderer.invoke('endpaper:getPageLinks', pageId),
  listComments: (pageId?: string): Promise<Comment[]> => ipcRenderer.invoke('endpaper:listComments', pageId),
  addComment: (pageId: string, body: string): Promise<{ state: NotebookState; comment: Comment }> =>
    ipcRenderer.invoke('endpaper:addComment', pageId, body),
  search: (query: string, limit?: number): Promise<SearchHit[]> => ipcRenderer.invoke('endpaper:search', query, limit),
  savePage: (pageId: string, blocks: BlockInput[]): Promise<{ state: NotebookState; page: PagePayload }> =>
    ipcRenderer.invoke('endpaper:savePage', pageId, blocks),
  updateEntityFields: (entityId: string, patch: Record<string, unknown>): Promise<{ state: NotebookState; result: WriteResult }> =>
    ipcRenderer.invoke('endpaper:updateEntityFields', entityId, patch),
  setBlockTag: (blockId: string, newTag: string | null): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:setBlockTag', blockId, newTag),
  bulkUpdateField: (
    entityIds: string[],
    fieldKey: string,
    value: unknown,
  ): Promise<{ state: NotebookState; result: BulkWriteResult }> =>
    ipcRenderer.invoke('endpaper:bulkUpdateField', entityIds, fieldKey, value),
  bulkSetTag: (entityIds: string[], newTag: string | null): Promise<{ state: NotebookState; result: BulkWriteResult }> =>
    ipcRenderer.invoke('endpaper:bulkSetTag', entityIds, newTag),
  bulkDeleteEntities: (entityIds: string[]): Promise<{ state: NotebookState; result: BulkWriteResult }> =>
    ipcRenderer.invoke('endpaper:bulkDeleteEntities', entityIds),
  createPage: (title: string, parentPageId?: string | null): Promise<{ state: NotebookState; page: PagePayload }> =>
    ipcRenderer.invoke('endpaper:createPage', title, parentPageId ?? null),
  renamePage: (pageId: string, title: string): Promise<{ state: NotebookState; page: PagePayload }> =>
    ipcRenderer.invoke('endpaper:renamePage', pageId, title),
  setPageParent: (pageId: string, parentId: string | null): Promise<{ state: NotebookState; page: PagePayload }> =>
    ipcRenderer.invoke('endpaper:setPageParent', pageId, parentId),
  movePage: (pageId: string, direction: 'up' | 'down'): Promise<{ state: NotebookState; page: PagePayload }> =>
    ipcRenderer.invoke('endpaper:movePage', pageId, direction),
  deletePage: (pageId: string): Promise<{ state: NotebookState; removed: PageInfo; trash: TrashEntry[] }> =>
    ipcRenderer.invoke('endpaper:deletePage', pageId),
  listTrash: (): Promise<TrashEntry[]> => ipcRenderer.invoke('endpaper:listTrash'),
  restoreTrashPage: (pageId: string): Promise<{ state: NotebookState; page: PagePayload; trash: TrashEntry[] }> =>
    ipcRenderer.invoke('endpaper:restoreTrashPage', pageId),
  purgeTrashPage: (pageId: string): Promise<{ state: NotebookState; trash: TrashEntry[] }> =>
    ipcRenderer.invoke('endpaper:purgeTrashPage', pageId),
  approveOp: (id: number): Promise<{ state: NotebookState; op: OpRecord }> =>
    ipcRenderer.invoke('endpaper:approveOp', id),
  rejectOp: (id: number): Promise<{ state: NotebookState; op: OpRecord }> =>
    ipcRenderer.invoke('endpaper:rejectOp', id),
  undoOp: (id: number): Promise<{ state: NotebookState; op: OpRecord }> =>
    ipcRenderer.invoke('endpaper:undoOp', id),
  redoOp: (id: number): Promise<{ state: NotebookState; op: OpRecord }> =>
    ipcRenderer.invoke('endpaper:redoOp', id),
  listVersions: (): Promise<VersionInfo[]> => ipcRenderer.invoke('endpaper:listVersions'),
  saveVersion: (name: string): Promise<{ state: NotebookState; version: VersionInfo }> =>
    ipcRenderer.invoke('endpaper:saveVersion', name),
  restoreVersion: (
    id: string,
  ): Promise<{ state: NotebookState; version: VersionInfo; restorePoint: VersionInfo; op: OpRecord }> =>
    ipcRenderer.invoke('endpaper:restoreVersion', id),
  deleteVersion: (id: string): Promise<{ state: NotebookState; version: VersionInfo }> =>
    ipcRenderer.invoke('endpaper:deleteVersion', id),
  createConnection: (name: string, policy: ConnectionPolicy): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:createConnection', name, policy),
  setConnectionPolicy: (name: string, policy: ConnectionPolicy): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:setConnectionPolicy', name, policy),
  deleteConnection: (name: string): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:deleteConnection', name),
  setConnectionToken: (name: string, token?: string): Promise<{ state: NotebookState; token: string }> =>
    ipcRenderer.invoke('endpaper:setConnectionToken', name, token),
  clearConnectionToken: (name: string): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:clearConnectionToken', name),
  updateTagSchema: (tagName: string, fields: unknown): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:updateTagSchema', tagName, fields),
  renameTag: (tagName: string, newName: string): Promise<{ state: NotebookState; tag: TagSchema }> =>
    ipcRenderer.invoke('endpaper:renameTag', tagName, newName),
  updateTagMeta: (tagName: string, meta: TagMeta): Promise<{ state: NotebookState; tag: TagSchema }> =>
    ipcRenderer.invoke('endpaper:updateTagMeta', tagName, meta),
  deleteTag: (tagName: string): Promise<{ state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:deleteTag', tagName),
  createSavedView: (draft: SavedViewInput): Promise<{ state: NotebookState; view: SavedView }> =>
    ipcRenderer.invoke('endpaper:createSavedView', draft),
  deleteSavedView: (id: string): Promise<{ state: NotebookState; view: SavedView }> =>
    ipcRenderer.invoke('endpaper:deleteSavedView', id),
  importSavedViews: (views: unknown): Promise<{ state: NotebookState; result: SavedViewImportResult }> =>
    ipcRenderer.invoke('endpaper:importSavedViews', views),
  getSyncConfig: (): Promise<SyncConfigView> => ipcRenderer.invoke('endpaper:getSyncConfig'),
  configureSync: (input: SyncConfigInput): Promise<{ config: SyncConfigView; state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:configureSync', input),
  disableSync: (): Promise<{ config: SyncConfigView; state: NotebookState }> => ipcRenderer.invoke('endpaper:disableSync'),
  syncNow: (options?: SyncNowOptions): Promise<{ result: SyncResult; config: SyncConfigView; state: NotebookState }> =>
    ipcRenderer.invoke('endpaper:syncNow', options),
  pruneSyncRevisions: (keep: number): Promise<{ ok: boolean; result: PruneRevisionsResult }> =>
    ipcRenderer.invoke('endpaper:pruneSyncRevisions', keep),
  setSyncAutoSync: (enabled: boolean): Promise<{ config: SyncConfigView }> =>
    ipcRenderer.invoke('endpaper:setSyncAutoSync', enabled),
  startSyncWatch: (target?: SyncWatchTarget): Promise<{ started: boolean }> =>
    ipcRenderer.invoke('endpaper:startSyncWatch', target),
  stopSyncWatch: (): Promise<void> => ipcRenderer.invoke('endpaper:stopSyncWatch'),
  onSyncRevision: (callback: (revision: number) => void): (() => void) => {
    const listener = (_event: unknown, revision: number) => {
      if (typeof revision === 'number') callback(revision);
    };
    ipcRenderer.on('endpaper:syncRevision', listener);
    return () => {
      ipcRenderer.removeListener('endpaper:syncRevision', listener);
    };
  },
  onSyncWatchStatus: (callback: (status: SyncWatchStatus) => void): (() => void) => {
    const listener = (_event: unknown, status: SyncWatchStatus) => callback(status);
    ipcRenderer.on('endpaper:syncWatchStatus', listener);
    return () => {
      ipcRenderer.removeListener('endpaper:syncWatchStatus', listener);
    };
  },
  getUpdateStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke('endpaper:getUpdateStatus'),
  checkForUpdates: (): Promise<UpdateStatus> => ipcRenderer.invoke('endpaper:checkForUpdates'),
  downloadUpdate: (): Promise<UpdateStatus> => ipcRenderer.invoke('endpaper:downloadUpdate'),
  installUpdate: (): Promise<boolean> => ipcRenderer.invoke('endpaper:installUpdate'),
  onUpdateStatus: (callback: (status: UpdateStatus) => void): (() => void) => {
    const listener = (_event: unknown, status: UpdateStatus) => {
      if (status && typeof status === 'object' && typeof status.state === 'string') callback(status);
    };
    ipcRenderer.on('endpaper:updateStatus', listener);
    return () => {
      ipcRenderer.removeListener('endpaper:updateStatus', listener);
    };
  },
  exportNotebook: (): Promise<{ state: NotebookState; files: ExportResult }> =>
    ipcRenderer.invoke('endpaper:exportNotebook'),
  importCsv: (payload: CsvImportInput): Promise<{ state: NotebookState; result: ImportResult }> =>
    ipcRenderer.invoke('endpaper:importCsv', payload),
  importMarkdown: (text: string): Promise<{ state: NotebookState; result: ImportResult }> =>
    ipcRenderer.invoke('endpaper:importMarkdown', text),
  importAttachmentFile: async (file: File): Promise<AttachmentImportResult> => {
    if (!file || typeof file.slice !== 'function' || typeof file.name !== 'string') {
      throw new Error('Invalid attachment.');
    }
    let filePath = '';
    try {
      filePath = webUtils.getPathForFile(file);
    } catch {
      filePath = '';
    }
    if (filePath) {
      return ipcRenderer.invoke('endpaper:importAttachmentFile', {
        path: filePath,
        fileName: file.name,
        mimeType: file.type || '',
      });
    }
    // A File with no OS path (for example an in-memory drag/drop source) is
    // sent in bounded chunks. Main stages it on disk and calls the same
    // streaming core import; inline base64 never enters block text.
    const uploadId = await ipcRenderer.invoke('endpaper:beginAttachmentUpload', {
      fileName: file.name,
      mimeType: file.type || '',
    });
    try {
      const chunkSize = 2 * 1024 * 1024;
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        const buffer = await file.slice(offset, offset + chunkSize).arrayBuffer();
        await ipcRenderer.invoke('endpaper:appendAttachmentUpload', uploadId, new Uint8Array(buffer));
      }
      return await ipcRenderer.invoke('endpaper:finishAttachmentUpload', uploadId);
    } catch (error) {
      try {
        await ipcRenderer.invoke('endpaper:cancelAttachmentUpload', uploadId);
      } catch {
        // the failed upload was already discarded
      }
      throw error;
    }
  },
  getAttachmentBlobPreview: (blobId: string): Promise<{ ok: boolean; base64?: string; error?: string }> =>
    ipcRenderer.invoke('endpaper:getAttachmentBlobPreview', blobId),
  openAttachment: (spec: AttachmentSpec): Promise<OpenAttachmentResult> =>
    ipcRenderer.invoke('endpaper:openAttachment', spec),
  openLink: (url: string): Promise<OpenLinkResult> => ipcRenderer.invoke('endpaper:openLink', url),
  getRevision: (): Promise<number> => ipcRenderer.invoke('endpaper:getRevision'),
  getChangeStamp: (): Promise<NotebookChangeStamp> => ipcRenderer.invoke('endpaper:getChangeStamp'),
  getInfo: (): Promise<AppInfo> => ipcRenderer.invoke('endpaper:getInfo'),
};

contextBridge.exposeInMainWorld('endpaper', api);

export type EndpaperApi = typeof api;

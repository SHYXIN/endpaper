import { useState } from 'react';
import type { SyncConfigInput, SyncConfigView, SyncResult } from '@endpaper/core';

interface Props {
  config: SyncConfigView | null;
  syncIntervalMs: number;
  onClose: () => void;
  onConfigure: (input: SyncConfigInput) => Promise<void>;
  onDisable: () => Promise<void>;
  onSync: (force?: 'push' | 'pull') => Promise<SyncResult>;
  onSetAutoSync: (enabled: boolean) => Promise<void>;
}

function timeLabel(value: string | null | undefined): string {
  if (!value) return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function intervalLabel(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
}

export function SyncDrawer({ config, syncIntervalMs, onClose, onConfigure, onDisable, onSync, onSetAutoSync }: Props) {
  const [serverUrl, setServerUrl] = useState(config?.serverUrl ?? 'http://127.0.0.1:8787');
  const [notebookId, setNotebookId] = useState(config?.notebookId ?? `nb-${Math.random().toString(36).slice(2, 10)}`);
  const [passphrase, setPassphrase] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);

  async function run<T>(action: () => Promise<T>, after?: (value: T) => void) {
    setBusy(true);
    setError('');
    try {
      const value = await action();
      after?.(value);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleEnable(event: React.FormEvent) {
    event.preventDefault();
    await run(() =>
      onConfigure({
        serverUrl: serverUrl.trim(),
        notebookId: notebookId.trim(),
        passphrase,
        token: token.trim() || undefined,
      }),
    );
  }

  const configured = Boolean(config?.configured);

  return (
    <div className="drawer-backdrop" onMouseDown={onClose}>
      <aside className="drawer" role="dialog" aria-label="Sync" data-testid="sync-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <p className="eyebrow">Self-hosted, end-to-end encrypted</p>
            <h2>Sync</h2>
            <p className="drawer-sub">
              The server stores one encrypted snapshot per revision. Your passphrase stays on this computer and derives the
              encryption key locally.
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close sync" data-testid="sync-close" onClick={onClose}>
            ✕
          </button>
        </header>

        {!configured ? (
          <form className="sync-form" onSubmit={handleEnable}>
            <label className="field">
              <span className="field-label">Server URL</span>
              <input
                data-testid="sync-server-url"
                type="url"
                value={serverUrl}
                placeholder="http://127.0.0.1:8787"
                autoComplete="off"
                onChange={(event) => setServerUrl(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Notebook id</span>
              <input
                data-testid="sync-notebook-id"
                type="text"
                value={notebookId}
                autoComplete="off"
                onChange={(event) => setNotebookId(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Passphrase (min 8 characters)</span>
              <input
                data-testid="sync-passphrase"
                type="password"
                value={passphrase}
                autoComplete="new-password"
                onChange={(event) => setPassphrase(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Bearer token (optional)</span>
              <input
                data-testid="sync-token"
                type="password"
                value={token}
                autoComplete="off"
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
            <button type="submit" className="btn-primary" data-testid="sync-enable" disabled={busy || !passphrase || !serverUrl.trim() || !notebookId.trim()}>
              {busy ? 'Enabling…' : 'Enable sync'}
            </button>
            <p className="drawer-sub">
              Use the same server URL, notebook id, and passphrase on another device to join. The first sync on a new device
              reports a conflict until you choose Pull remote.
            </p>
          </form>
        ) : (
          <div className="sync-configured">
            <dl className="sync-meta">
              <div>
                <dt>Server</dt>
                <dd data-testid="sync-info-server">{config?.serverUrl}</dd>
              </div>
              <div>
                <dt>Notebook id</dt>
                <dd data-testid="sync-info-notebook">{config?.notebookId}</dd>
              </div>
              <div>
                <dt>Device id</dt>
                <dd className="mono">{config?.deviceId}</dd>
              </div>
              <div>
                <dt>Last synced revision</dt>
                <dd data-testid="sync-info-revision">{config?.baseRemoteRevision ?? 0}</dd>
              </div>
              <div>
                <dt>Last synced at</dt>
                <dd data-testid="sync-info-time">{timeLabel(config?.lastSyncedAt)}</dd>
              </div>
            </dl>
            <div className="sync-actions">
              <button
                type="button"
                className="btn-primary"
                data-testid="sync-now"
                disabled={busy}
                onClick={() => void run(() => onSync(), setResult)}
              >
                {busy ? 'Syncing…' : 'Sync now'}
              </button>
              <button
                type="button"
                className="btn-secondary"
                data-testid="sync-force-pull"
                disabled={busy}
                onClick={() => void run(() => onSync('pull'), setResult)}
              >
                Pull remote (replace local)
              </button>
              <button
                type="button"
                className="btn-secondary danger-outline"
                data-testid="sync-force-push"
                disabled={busy}
                onClick={() => void run(() => onSync('push'), setResult)}
              >
                Push local (overwrite remote)
              </button>
            </div>
            <label className="sync-auto">
              <input
                type="checkbox"
                data-testid="sync-auto"
                checked={config?.autoSync !== false}
                disabled={busy}
                onChange={(event) => void run(() => onSetAutoSync(event.target.checked))}
              />
              <span>Auto-sync every {intervalLabel(syncIntervalMs)} while Endpaper is open</span>
            </label>
            {result ? (
              <p className={`sync-result action-${result.action}`} data-testid="sync-status" data-action={result.action} role="status">
                {result.message}
              </p>
            ) : null}
            <p className="drawer-sub">
              Sync now pushes when only local files changed, pulls when only the server changed, and merges edits to different
              fields. When both sides changed the same field, it stops with a conflict. Local edits made before a forced pull
              are replaced by the remote snapshot.
            </p>
            <button
              type="button"
              className="btn-small sync-disable"
              data-testid="sync-disable"
              disabled={busy}
              onClick={() => {
                setResult(null);
                void run(() => onDisable());
              }}
            >
              Disable sync on this device
            </button>
          </div>
        )}

        {error ? (
          <p className="dialog-error" role="alert" data-testid="sync-error">
            {error}
          </p>
        ) : null}
      </aside>
    </div>
  );
}

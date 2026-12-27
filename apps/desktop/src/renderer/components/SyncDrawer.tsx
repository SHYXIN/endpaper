import { useState } from 'react';
import type { SyncConfigInput, SyncConfigView, SyncResult, SyncWatchStatus } from '@endpaper/core';
import { languageLocale, useI18n, type Translate } from '../i18n';

interface Props {
  config: SyncConfigView | null;
  syncIntervalMs: number;
  liveStatus?: SyncWatchStatus | null;
  onClose: () => void;
  onConfigure: (input: SyncConfigInput) => Promise<void>;
  onDisable: () => Promise<void>;
  onSync: (force?: 'push' | 'pull') => Promise<SyncResult>;
  onSetAutoSync: (enabled: boolean) => Promise<void>;
}

function timeLabel(value: string | null | undefined, locale: string, never: string): string {
  if (!value) return never;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
}

function intervalLabel(ms: number, t: Translate): string {
  return ms < 1000 ? t('{value} ms', { value: ms }) : t('{value} s', { value: Math.round(ms / 1000) });
}

function liveStatusLabel(status: SyncWatchStatus | null | undefined, t: Translate): string {
  const state = status?.state;
  if (state === 'live') return t('Live updates connected');
  if (state === 'connecting') return t('Connecting live updates…');
  if (state === 'retrying') return t('Live updates reconnecting…');
  if (state === 'error') {
    return t('Live updates stopped: {error}', { error: status?.error ?? t('Unknown error') });
  }
  return t('Live updates off');
}

export function SyncDrawer({ config, syncIntervalMs, liveStatus, onClose, onConfigure, onDisable, onSync, onSetAutoSync }: Props) {
  const { t, language } = useI18n();
  const locale = languageLocale(language);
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
      <aside className="drawer" role="dialog" aria-label={t('Sync')} data-testid="sync-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <p className="eyebrow">{t('Self-hosted, end-to-end encrypted')}</p>
            <h2>{t('Sync')}</h2>
            <p className="drawer-sub">
              {t(
                'The server stores one encrypted snapshot per revision. Your passphrase stays on this computer and derives the encryption key locally.',
              )}
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label={t('Close sync')} data-testid="sync-close" onClick={onClose}>
            ✕
          </button>
        </header>

        {!configured ? (
          <form className="sync-form" onSubmit={handleEnable}>
            <label className="field">
              <span className="field-label">{t('Server URL')}</span>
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
              <span className="field-label">{t('Notebook id')}</span>
              <input
                data-testid="sync-notebook-id"
                type="text"
                value={notebookId}
                autoComplete="off"
                onChange={(event) => setNotebookId(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">{t('Passphrase (min 8 characters)')}</span>
              <input
                data-testid="sync-passphrase"
                type="password"
                value={passphrase}
                autoComplete="new-password"
                onChange={(event) => setPassphrase(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">{t('Bearer token (optional)')}</span>
              <input
                data-testid="sync-token"
                type="password"
                value={token}
                autoComplete="off"
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
            <button type="submit" className="btn-primary" data-testid="sync-enable" disabled={busy || !passphrase || !serverUrl.trim() || !notebookId.trim()}>
              {busy ? t('Enabling…') : t('Enable sync')}
            </button>
            <p className="drawer-sub">
              {t(
                'Use the same server URL, notebook id, and passphrase on another device to join. The first sync on a new device reports a conflict until you choose Pull remote.',
              )}
            </p>
          </form>
        ) : (
          <div className="sync-configured">
            <dl className="sync-meta">
              <div>
                <dt>{t('Server')}</dt>
                <dd data-testid="sync-info-server">{config?.serverUrl}</dd>
              </div>
              <div>
                <dt>{t('Notebook id')}</dt>
                <dd data-testid="sync-info-notebook">{config?.notebookId}</dd>
              </div>
              <div>
                <dt>{t('Device id')}</dt>
                <dd className="mono">{config?.deviceId}</dd>
              </div>
              <div>
                <dt>{t('Last synced revision')}</dt>
                <dd data-testid="sync-info-revision">{config?.baseRemoteRevision ?? 0}</dd>
              </div>
              <div>
                <dt>{t('Last synced at')}</dt>
                <dd data-testid="sync-info-time">{timeLabel(config?.lastSyncedAt, locale, t('Never'))}</dd>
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
                {busy ? t('Syncing…') : t('Sync now')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                data-testid="sync-force-pull"
                disabled={busy}
                onClick={() => void run(() => onSync('pull'), setResult)}
              >
                {t('Pull remote (replace local)')}
              </button>
              <button
                type="button"
                className="btn-secondary danger-outline"
                data-testid="sync-force-push"
                disabled={busy}
                onClick={() => void run(() => onSync('push'), setResult)}
              >
                {t('Push local (overwrite remote)')}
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
              <span>{t('Auto-sync every {interval} while Endpaper is open', { interval: intervalLabel(syncIntervalMs, t) })}</span>
            </label>
            <p
              className={`sync-live state-${liveStatus?.state ?? 'off'}`}
              data-testid="live-sync-status"
              data-state={liveStatus?.state ?? 'off'}
              role="status"
            >
              {liveStatusLabel(liveStatus, t)}
            </p>
            {result ? (
              <p className={`sync-result action-${result.action}`} data-testid="sync-status" data-action={result.action} role="status">
                {result.message}
              </p>
            ) : null}
            <p className="drawer-sub">
              {t(
                'Sync now pushes when only local files changed, pulls when only the server changed, and merges edits to different fields. When both sides changed the same field, it stops with a conflict. Local edits made before a forced pull are replaced by the remote snapshot.',
              )}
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
              {t('Disable sync on this device')}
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

import { useEffect, useState } from 'react';
import type {
  MergeConflictChoice,
  MergeConflictDetail,
  PruneRevisionsResult,
  SyncConfigInput,
  SyncConfigView,
  SyncConflict,
  SyncResult,
  SyncWatchStatus,
} from '@endpaper/core';
import { languageLocale, useI18n, type Translate, type TranslateCore } from '../i18n';

interface Props {
  config: SyncConfigView | null;
  syncIntervalMs: number;
  liveStatus?: SyncWatchStatus | null;
  conflict?: SyncConflict | null;
  onClose: () => void;
  onConfigure: (input: SyncConfigInput) => Promise<void>;
  onDisable: () => Promise<void>;
  onSync: (force?: 'push' | 'pull') => Promise<SyncResult>;
  onResolve: (resolutions: Record<string, MergeConflictChoice>) => Promise<SyncResult>;
  onPrune: (keep: number) => Promise<PruneRevisionsResult>;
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

function liveStatusLabel(status: SyncWatchStatus | null | undefined, t: Translate, tc: TranslateCore): string {
  const state = status?.state;
  if (state === 'live') return t('Live updates connected');
  if (state === 'connecting') return t('Connecting live updates…');
  if (state === 'retrying') return t('Live updates reconnecting…');
  if (state === 'error') {
    return t('Live updates stopped: {error}', { error: tc(status?.error ?? t('Unknown error')) });
  }
  return t('Live updates off');
}

function conflictKindLabel(kind: MergeConflictDetail['kind'], t: Translate): string {
  if (kind === 'same-field') return t('Same field');
  if (kind === 'delete-vs-edit') return t('Delete vs edit');
  if (kind === 'older-op-log') return t('Older change log');
  return t('Other conflict');
}

function conflictPreview(value: unknown, exists: boolean | undefined, t: Translate): string {
  if (exists === false) return t('Deleted on this side');
  if (value === undefined) return t('(empty)');
  if (value === null) return 'null';
  if (typeof value === 'string') return value || t('(empty)');
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SyncDrawer({
  config,
  syncIntervalMs,
  liveStatus,
  conflict,
  onClose,
  onConfigure,
  onDisable,
  onSync,
  onResolve,
  onPrune,
  onSetAutoSync,
}: Props) {
  const { t, tc, language } = useI18n();
  const locale = languageLocale(language);
  const [serverUrl, setServerUrl] = useState(config?.serverUrl ?? 'http://127.0.0.1:8787');
  const [notebookId, setNotebookId] = useState(config?.notebookId ?? `nb-${Math.random().toString(36).slice(2, 10)}`);
  const [passphrase, setPassphrase] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [choices, setChoices] = useState<Record<string, MergeConflictChoice>>({});
  const [resolving, setResolving] = useState(false);
  const [conflictError, setConflictError] = useState('');
  const [pruneKeep, setPruneKeep] = useState('5');
  const [pruneBusy, setPruneBusy] = useState(false);
  const [pruneStatus, setPruneStatus] = useState('');
  const [pruneError, setPruneError] = useState('');

  useEffect(() => {
    setChoices((previous) => {
      if (!conflict) return Object.keys(previous).length === 0 ? previous : {};
      const next: Record<string, MergeConflictChoice> = {};
      for (const detail of conflict.details) {
        const choice = previous[detail.id];
        if (choice && detail.choices.includes(choice)) next[detail.id] = choice;
      }
      return next;
    });
  }, [conflict]);

  async function run<T>(action: () => Promise<T>, after?: (value: T) => void) {
    setBusy(true);
    setError('');
    try {
      const value = await action();
      after?.(value);
    } catch (err) {
      setError(messageOf(err));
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

  const allChosen = Boolean(
    conflict &&
      conflict.details.length > 0 &&
      conflict.details.every((detail) => {
        const choice = choices[detail.id];
        return (choice === 'local' || choice === 'remote') && detail.choices.includes(choice);
      }),
  );

  async function handleResolve() {
    if (!conflict || resolving) return;
    if (!allChosen) {
      setConflictError(t('Choose a side for every conflict before applying.'));
      return;
    }
    setResolving(true);
    setConflictError('');
    try {
      const outcome = await onResolve(choices);
      setResult(outcome);
      if (outcome.action === 'conflict') {
        setConflictError(outcome.message);
      }
    } catch (err) {
      setConflictError(messageOf(err));
    } finally {
      setResolving(false);
    }
  }

  async function handlePrune() {
    const keep = Number(pruneKeep.trim());
    if (!pruneKeep.trim() || !Number.isInteger(keep) || keep < 1 || keep > 1000) {
      setPruneError(t('Enter a whole number from 1 to 1000.'));
      setPruneStatus('');
      return;
    }
    setPruneBusy(true);
    setPruneError('');
    setPruneStatus('');
    try {
      const pruned = await onPrune(keep);
      setPruneStatus(
        t('Kept the newest {kept} server revisions. Pruned {pruned}. Latest revision: {latest}; oldest kept: {oldest}.', {
          kept: pruned.kept,
          pruned: pruned.pruned,
          latest: pruned.latestRevision,
          oldest: pruned.oldestKeptRevision,
        }),
      );
    } catch (err) {
      setPruneError(messageOf(err));
    } finally {
      setPruneBusy(false);
    }
  }

  const configured = Boolean(config?.configured);
  const disabled = busy || resolving;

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
                'Use the same server URL, notebook id, and passphrase on another device to join. The first sync on a new device reports a conflict until you choose a whole-notebook side or start from remote.',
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
                disabled={disabled}
                onClick={() => void run(() => onSync(), setResult)}
              >
                {busy ? t('Syncing…') : t('Sync now')}
              </button>
              <p className="sync-quickfix-title">{t('Whole-notebook quick fixes')}</p>
              <button
                type="button"
                className="btn-secondary"
                data-testid="sync-force-pull"
                disabled={disabled}
                onClick={() => void run(() => onSync('pull'), setResult)}
              >
                {t('Use all remote (replace local)')}
              </button>
              <button
                type="button"
                className="btn-secondary danger-outline"
                data-testid="sync-force-push"
                disabled={disabled}
                onClick={() => void run(() => onSync('push'), setResult)}
              >
                {t('Use all local (overwrite remote)')}
              </button>
              <p className="drawer-sub sync-quickfix-note">
                {t(
                  'These two actions replace the whole notebook and discard the other side. Apply chosen sides merges only the conflicts you selected.',
                )}
              </p>
            </div>
            <label className="sync-auto">
              <input
                type="checkbox"
                data-testid="sync-auto"
                checked={config?.autoSync !== false}
                disabled={disabled}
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
              {liveStatusLabel(liveStatus, t, tc)}
            </p>
            {result ? (
              <p className={`sync-result action-${result.action}`} data-testid="sync-status" data-action={result.action} role="status">
                {tc(result.message)}
              </p>
            ) : null}

            {conflict ? (
              <section className="conflict-panel" data-testid="conflict-panel" aria-label={t('Pending conflict')}>
                <h3>{t('Pending conflict')}</h3>
                <p className="drawer-sub">
                  {t('Choose what to keep for each conflict, then apply. Unrelated changes from both sides are kept.')}
                </p>
                {conflict.details.length === 0 ? (
                  <p className="conflict-summary">{tc(conflict.summary)}</p>
                ) : (
                  conflict.details.map((detail, index) => {
                    const localAllowed = detail.choices.includes('local');
                    const remoteAllowed = detail.choices.includes('remote');
                    const chosen = choices[detail.id];
                    return (
                      <div
                        className="conflict-item"
                        data-testid={`conflict-item-${index}`}
                        data-conflict-id={detail.id}
                        data-kind={detail.kind}
                        key={detail.id}
                      >
                        <div className="conflict-head">
                          <span className="conflict-kind" data-testid={`conflict-kind-${index}`}>
                            {conflictKindLabel(detail.kind, t)}
                          </span>
                          {detail.label ? <span className="conflict-label">{detail.label}</span> : null}
                          {detail.field ? <code className="conflict-field">{detail.field}</code> : null}
                        </div>
                        <p className="conflict-summary">{tc(detail.summary)}</p>
                        {detail.choices.length === 0 ? (
                          <p className="drawer-sub">
                            {t('This conflict can only be settled with Use all local or Use all remote.')}
                          </p>
                        ) : (
                          <div className="conflict-sides">
                            <label className={`conflict-side${chosen === 'local' ? ' is-chosen' : ''}`}>
                              <input
                                type="radio"
                                name={`conflict-choice-${index}`}
                                value="local"
                                data-testid={`conflict-local-${index}`}
                                checked={chosen === 'local'}
                                disabled={disabled || !localAllowed}
                                onChange={() => setChoices((previous) => ({ ...previous, [detail.id]: 'local' }))}
                              />
                              <span className="conflict-side-name">{t('Local')}</span>
                              <span className="conflict-preview" data-testid={`conflict-local-preview-${index}`}>
                                {conflictPreview(detail.localValue, detail.localExists, t)}
                              </span>
                            </label>
                            <label className={`conflict-side${chosen === 'remote' ? ' is-chosen' : ''}`}>
                              <input
                                type="radio"
                                name={`conflict-choice-${index}`}
                                value="remote"
                                data-testid={`conflict-remote-${index}`}
                                checked={chosen === 'remote'}
                                disabled={disabled || !remoteAllowed}
                                onChange={() => setChoices((previous) => ({ ...previous, [detail.id]: 'remote' }))}
                              />
                              <span className="conflict-side-name">{t('Remote')}</span>
                              <span className="conflict-preview" data-testid={`conflict-remote-preview-${index}`}>
                                {conflictPreview(detail.remoteValue, detail.remoteExists, t)}
                              </span>
                            </label>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
                {conflict.details.some((detail) => detail.kind === 'older-op-log') ? (
                  <p className="conflict-warning">
                    {t(
                      'For an older change log conflict, the chosen side keeps its history. Newer ops from the other side may be lost.',
                    )}
                  </p>
                ) : null}
                {resolving ? (
                  <p className="conflict-loading" data-testid="conflict-loading" role="status">
                    {t('Applying…')}
                  </p>
                ) : null}
                <button
                  type="button"
                  className="btn-primary"
                  data-testid="conflict-apply"
                  disabled={disabled || !allChosen}
                  onClick={() => void handleResolve()}
                >
                  {t('Apply chosen sides')}
                </button>
                {conflictError ? (
                  <p className="dialog-error" role="alert" data-testid="conflict-error">
                    {tc(conflictError)}
                  </p>
                ) : null}
              </section>
            ) : null}

            <p className="drawer-sub">
              {t(
                'Sync now pushes when only local files changed, pulls when only the server changed, and merges edits to different fields and pages. When it stops on a conflict, choose a side for each conflict and apply. Local edits made before a forced pull are replaced by the remote snapshot.',
              )}
            </p>

            <section className="prune-panel" data-testid="prune-history-section" aria-label={t('Server snapshot history')}>
              <h3>{t('Server snapshot history')}</h3>
              <p className="drawer-sub">
                {t('Pruning deletes older encrypted snapshots from the server. It cannot be undone. The latest revision is always kept.')}
              </p>
              <label className="field prune-field">
                <span className="field-label">{t('Keep newest revisions')}</span>
                <input
                  data-testid="prune-keep-input"
                  type="number"
                  min={1}
                  max={1000}
                  step={1}
                  value={pruneKeep}
                  disabled={pruneBusy}
                  onChange={(event) => setPruneKeep(event.target.value)}
                />
              </label>
              <p className="drawer-sub">
                {t('The newest revision and this many revisions in total stay on the server.')}
              </p>
              <button
                type="button"
                className="btn-secondary prune-button"
                data-testid="prune-history-button"
                disabled={pruneBusy}
                onClick={() => void handlePrune()}
              >
                {pruneBusy ? t('Pruning…') : t('Prune old snapshots')}
              </button>
              {pruneStatus ? (
                <p className="sync-result" data-testid="prune-status" role="status">
                  {pruneStatus}
                </p>
              ) : null}
              {pruneError ? (
                <p className="dialog-error" role="alert" data-testid="prune-error">
                  {tc(pruneError)}
                </p>
              ) : null}
            </section>

            <button
              type="button"
              className="btn-small sync-disable"
              data-testid="sync-disable"
              disabled={disabled || pruneBusy}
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
            {tc(error)}
          </p>
        ) : null}
      </aside>
    </div>
  );
}

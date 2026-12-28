import { useMemo, useState } from 'react';
import type { EntityRecord, OpRecord, PageInfo, TagSchema, VersionInfo } from '@endpaper/core';
import { localizeOpSummaries } from '@endpaper/core/messages';
import { languageLocale, useI18n } from '../i18n';

interface Props {
  ops: OpRecord[];
  tags: TagSchema[];
  entities: EntityRecord[];
  pages: PageInfo[];
  versions: VersionInfo[];
  onClose: () => void;
  onApprove: (id: number) => void;
  onReject: (id: number) => void;
  onUndo: (id: number) => void;
  onRedo: (id: number) => void;
  onApproveAll: (ids: number[]) => void;
  onRejectAll: (ids: number[]) => void;
  onSaveVersion: (name: string) => Promise<void>;
  onRestoreVersion: (id: string) => Promise<void>;
  onDeleteVersion: (id: string) => Promise<void>;
}

function timeLabel(ts: string, locale: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function HistoryDrawer({
  ops,
  tags,
  entities,
  pages,
  versions,
  onClose,
  onApprove,
  onReject,
  onUndo,
  onRedo,
  onApproveAll,
  onRejectAll,
  onSaveVersion,
  onRestoreVersion,
  onDeleteVersion,
}: Props) {
  const { t, tc, language } = useI18n();
  const locale = languageLocale(language);
  const summaries = useMemo(
    () => localizeOpSummaries(ops, language, { tags, entities, pages }),
    [ops, language, tags, entities, pages],
  );
  const pending = ops.filter((op) => op.status === 'pending');
  const latestAppliedId = ops.reduce<number | null>(
    (latest, op) => (op.status === 'applied' && (latest === null || op.id > latest) ? op.id : latest),
    null,
  );
  const [versionName, setVersionName] = useState('');
  const [versionError, setVersionError] = useState<string | null>(null);
  const [busyVersion, setBusyVersion] = useState<string | null>(null);

  const runVersionAction = async (key: string, action: () => Promise<void>) => {
    if (busyVersion !== null) return;
    setVersionError(null);
    setBusyVersion(key);
    try {
      await action();
    } catch (error) {
      setVersionError(errorText(error));
    } finally {
      setBusyVersion(null);
    }
  };

  const handleSaveVersion = () =>
    runVersionAction('save', async () => {
      await onSaveVersion(versionName);
      setVersionName('');
    });

  return (
    <div className="drawer-backdrop" onMouseDown={onClose}>
      <aside className="drawer" role="dialog" aria-label={t('History')} data-testid="history-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <p className="eyebrow">{t('Audit trail')}</p>
            <h2>{t('History')}</h2>
            <p className="drawer-sub">
              {t('Every change by you and your agents. Undo or redo a change, restore a saved version, or approve agent writes.')}
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label={t('Close history')} data-testid="history-close" onClick={onClose}>
            ✕
          </button>
        </header>

        <section className="versions-panel" data-testid="versions-panel" aria-label={t('Versions')}>
          <div className="versions-head">
            <div>
              <p className="eyebrow">{t('Local snapshots')}</p>
              <h3>
                {t('Versions')} <span className="version-count" data-testid="version-count">{versions.length}</span>
              </h3>
            </div>
          </div>
          <p className="versions-sub">
            {t('Named versions and restore points are saved only in this notebook file. They are not synced or exported.')}
          </p>
          <p className="versions-note">
            {t('Restoring replaces the current notebook content with the version and saves a restore point first. History is not rolled back.')}
          </p>
          <form
            className="version-save-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSaveVersion();
            }}
          >
            <input
              type="text"
              data-testid="version-name-input"
              aria-label={t('Version name')}
              placeholder={t('Name this version')}
              maxLength={120}
              autoComplete="off"
              value={versionName}
              disabled={busyVersion !== null}
              onChange={(event) => {
                setVersionName(event.target.value);
                if (versionError) setVersionError(null);
              }}
            />
            <button type="submit" className="btn-small primary" data-testid="save-version" disabled={busyVersion !== null}>
              {t('Save version')}
            </button>
          </form>
          {versionError ? (
            <p className="version-error" role="alert" data-testid="version-error">
              {tc(versionError)}
            </p>
          ) : null}
          <div className="version-list" data-testid="version-list">
            {versions.length === 0 ? (
              <p className="empty-note version-empty" data-testid="version-empty">
                {t('No saved versions yet.')}
              </p>
            ) : (
              versions.map((version) => (
                <article
                  key={version.id}
                  className="version-row"
                  data-testid={`version-${version.id}`}
                  data-version-id={version.id}
                  data-kind={version.kind}
                >
                  <div className="version-info">
                    <strong className="version-name">{version.name}</strong>
                    <div className="version-meta">
                      <span className={`version-kind kind-${version.kind}`}>
                        {version.kind === 'restore-point' ? t('Restore point') : t('Named version')}
                      </span>
                      <time dateTime={version.createdAt}>{timeLabel(version.createdAt, locale)}</time>
                    </div>
                    {version.kind === 'restore-point' && version.restoreOf ? (
                      <p className="version-reason" data-testid={`version-reason-${version.id}`}>
                        {t('Saved automatically before restoring {name}', { name: version.restoreOf.name })}
                      </p>
                    ) : null}
                  </div>
                  <div className="version-actions">
                    <button
                      type="button"
                      className="btn-small"
                      data-testid={`restore-version-${version.id}`}
                      disabled={busyVersion !== null}
                      onClick={() => void runVersionAction(version.id, () => onRestoreVersion(version.id))}
                    >
                      {t('Restore')}
                    </button>
                    <button
                      type="button"
                      className="btn-small danger"
                      data-testid={`delete-version-${version.id}`}
                      disabled={busyVersion !== null}
                      onClick={() => void runVersionAction(version.id, () => onDeleteVersion(version.id))}
                    >
                      {t('Delete')}
                    </button>
                  </div>
                </article>
              ))
            )}
          </div>
        </section>

        {pending.length > 0 ? (
          <div className="pending-bar" data-testid="pending-bar">
            <span>
              {pending.length === 1
                ? t('{count} pending change needs review', { count: pending.length })
                : t('{count} pending changes need review', { count: pending.length })}
            </span>
            <div className="pending-actions">
              <button type="button" className="btn-small primary" data-testid="approve-all" onClick={() => onApproveAll(pending.map((op) => op.id))}>
                {t('Approve all')}
              </button>
              <button type="button" className="btn-small" data-testid="reject-all" onClick={() => onRejectAll(pending.map((op) => op.id))}>
                {t('Reject all')}
              </button>
            </div>
          </div>
        ) : null}
        <div className="op-list" data-testid="op-list">
          {ops.length === 0 ? (
            <p className="empty-note">{t('No changes yet. Edit a block or connect an agent to see history here.')}</p>
          ) : null}
          {ops.map((op) => (
            <article
              key={op.id}
              className={`op-row status-${op.status}`}
              data-testid={`op-row-${op.id}`}
              data-status={op.status}
              data-revert-of={op.revertOf ?? ''}
              data-redo-of={op.redoOf ?? ''}
            >
              <div className="op-top">
                <span className={`op-actor ${op.actorKind}`}>
                  {op.actorKind === 'agent' ? t('Agent · {name}', { name: op.actorName }) : t('You')}
                </span>
                <span className="op-id">#{op.id}</span>
                <span className={`op-badge ${op.status}`} data-testid={`op-status-${op.id}`}>
                  {t(op.status)}
                </span>
              </div>
              <p className="op-summary" data-testid={`op-summary-${op.id}`}>
                {summaries.get(op.id) ?? op.summary}
              </p>
              <div className="op-foot">
                <span className="op-time">{timeLabel(op.ts, locale)}</span>
                <span className="op-actions">
                  {op.status === 'pending' ? (
                    <>
                      <button type="button" className="btn-small primary" data-testid={`approve-op-${op.id}`} onClick={() => onApprove(op.id)}>
                        {t('Approve')}
                      </button>
                      <button type="button" className="btn-small" data-testid={`reject-op-${op.id}`} onClick={() => onReject(op.id)}>
                        {t('Reject')}
                      </button>
                    </>
                  ) : null}
                  {op.status === 'applied' && op.revertOf === null ? (
                    <button type="button" className="btn-small" data-testid={`undo-op-${op.id}`} onClick={() => onUndo(op.id)}>
                      {t('Undo this')}
                    </button>
                  ) : null}
                  {op.status === 'applied' && op.revertOf !== null && op.id === latestAppliedId ? (
                    <button type="button" className="btn-small primary" data-testid={`redo-op-${op.id}`} onClick={() => onRedo(op.id)}>
                      {t('Redo')}
                    </button>
                  ) : null}
                </span>
              </div>
            </article>
          ))}
        </div>
      </aside>
    </div>
  );
}

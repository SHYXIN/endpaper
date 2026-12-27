import type { OpRecord } from '@endpaper/core';
import { languageLocale, useI18n } from '../i18n';

interface Props {
  ops: OpRecord[];
  onClose: () => void;
  onApprove: (id: number) => void;
  onReject: (id: number) => void;
  onUndo: (id: number) => void;
  onApproveAll: (ids: number[]) => void;
  onRejectAll: (ids: number[]) => void;
}

function timeLabel(ts: string, locale: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function HistoryDrawer({ ops, onClose, onApprove, onReject, onUndo, onApproveAll, onRejectAll }: Props) {
  const { t, language } = useI18n();
  const locale = languageLocale(language);
  const pending = ops.filter((op) => op.status === 'pending');
  return (
    <div className="drawer-backdrop" onMouseDown={onClose}>
      <aside className="drawer" role="dialog" aria-label={t('History')} data-testid="history-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <p className="eyebrow">{t('Audit trail')}</p>
            <h2>{t('History')}</h2>
            <p className="drawer-sub">{t('Every change by you and your agents. Undo one change, or approve agent writes.')}</p>
          </div>
          <button type="button" className="icon-btn" aria-label={t('Close history')} data-testid="history-close" onClick={onClose}>
            ✕
          </button>
        </header>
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
            <article key={op.id} className={`op-row status-${op.status}`} data-testid={`op-row-${op.id}`} data-status={op.status}>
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
                {op.summary}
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
                </span>
              </div>
            </article>
          ))}
        </div>
      </aside>
    </div>
  );
}

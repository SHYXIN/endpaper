import {
  canCheckForUpdates,
  canDownloadUpdate,
  canInstallUpdate,
  type UpdateStatus,
} from '../../shared/update';
import { useI18n } from '../i18n';

interface UpdatesDrawerProps {
  status: UpdateStatus;
  onClose: () => void;
  onCheck: () => void;
  onDownload: () => void;
  onInstall: () => void;
}

export function UpdatesDrawer({ status, onClose, onCheck, onDownload, onInstall }: UpdatesDrawerProps) {
  const { t, tc } = useI18n();
  const percent = Math.round(status.percent ?? 0);
  let summary: string;
  if (!status.enabled) {
    summary = t('Update checks are available in packaged builds.');
  } else if (status.state === 'checking') {
    summary = t('Checking for updates…');
  } else if (status.state === 'available') {
    summary = t('Version {version} is available.', { version: status.version ?? '' });
  } else if (status.state === 'not-available') {
    summary = t("You're on the latest version.");
  } else if (status.state === 'downloading') {
    summary = t('Downloading update… {percent}%', { percent });
  } else if (status.state === 'downloaded') {
    summary = t('Version {version} is ready to install.', { version: status.version ?? '' });
  } else if (status.state === 'error') {
    summary = t('Update failed: {error}', { error: tc(status.error ?? t('Unknown error')) });
  } else {
    summary = t('Updates have not been checked yet.');
  }

  return (
    <div className="drawer-backdrop" onMouseDown={onClose}>
      <aside
        className="drawer"
        role="dialog"
        aria-label={t('Updates')}
        data-testid="updates-drawer"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="drawer-head">
          <div>
            <h2>{t('Updates')}</h2>
            <p className="drawer-sub">{t('Current version {version}', { version: status.currentVersion })}</p>
          </div>
          <button type="button" className="icon-btn" aria-label={t('Close')} data-testid="updates-close" onClick={onClose}>
            ×
          </button>
        </header>

        <p
          className={`update-status state-${status.state}`}
          role="status"
          aria-live="polite"
          data-testid="update-status"
          data-state={status.state}
          data-enabled={status.enabled ? 'true' : 'false'}
          data-version={status.version ?? ''}
        >
          {summary}
        </p>

        {status.state === 'downloading' ? (
          <div
            className="update-progress"
            role="progressbar"
            aria-label={t('Downloading update… {percent}%', { percent })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
        ) : null}

        <p className="drawer-sub">
          {t('Packaged builds check GitHub Releases for updates. Download and installation require your action.')}
        </p>

        <div className="update-actions">
          <button
            type="button"
            className="btn-primary"
            data-testid="update-check-button"
            disabled={!canCheckForUpdates(status)}
            onClick={onCheck}
          >
            {t('Check for updates')}
          </button>
          <button
            type="button"
            className="btn-secondary"
            data-testid="update-download-button"
            disabled={!canDownloadUpdate(status)}
            onClick={onDownload}
          >
            {t('Download update')}
          </button>
          <button
            type="button"
            className="btn-secondary"
            data-testid="update-install-button"
            disabled={!canInstallUpdate(status)}
            onClick={onInstall}
          >
            {t('Install and restart')}
          </button>
        </div>
      </aside>
    </div>
  );
}

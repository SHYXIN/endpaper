import { autoUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import {
  applyUpdateEvent,
  initialUpdateStatus,
  type UpdateEvent,
  type UpdateStatus,
} from '../shared/update';

interface UpdateServiceOptions {
  isPackaged: boolean;
  currentVersion: string;
  env: NodeJS.ProcessEnv;
  onStatusChange?: (status: UpdateStatus) => void;
}

const DEV_FEED_ENV = 'ENDPAPER_UPDATE_DEV_FEED_URL';

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function updateDevFeedUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export class UpdateService {
  private status: UpdateStatus;
  private started = false;
  private readonly enabled: boolean;
  private readonly onStatusChange?: (status: UpdateStatus) => void;

  constructor(options: UpdateServiceOptions) {
    const disabled = options.env.ENDPAPER_DISABLE_UPDATE_CHECK === '1';
    const devFeedUrl = options.isPackaged ? null : updateDevFeedUrl(options.env[DEV_FEED_ENV]);
    this.enabled = !disabled && (options.isPackaged || devFeedUrl !== null);
    this.status = initialUpdateStatus(options.currentVersion, this.enabled);
    this.onStatusChange = options.onStatusChange;

    if (!this.enabled) return;

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    if (!options.isPackaged && devFeedUrl) {
      autoUpdater.forceDevUpdateConfig = true;
      autoUpdater.setFeedURL({ provider: 'generic', url: devFeedUrl });
    }

    autoUpdater.on('checking-for-update', () => this.apply({ type: 'checking' }));
    autoUpdater.on('update-available', (info: UpdateInfo) =>
      this.apply({ type: 'available', version: info.version }),
    );
    autoUpdater.on('update-not-available', () => this.apply({ type: 'not-available' }));
    autoUpdater.on('download-progress', (progress: ProgressInfo) =>
      this.apply({ type: 'downloading', percent: progress.percent }),
    );
    autoUpdater.on('update-downloaded', (info: UpdateInfo) =>
      this.apply({ type: 'downloaded', version: info.version }),
    );
    autoUpdater.on('error', (error: Error) => this.apply({ type: 'error', message: errorMessage(error) }));
  }

  start(): void {
    if (!this.enabled || this.started) return;
    this.started = true;
    void this.check();
  }

  getStatus(): UpdateStatus {
    return { ...this.status };
  }

  async check(): Promise<UpdateStatus> {
    if (
      !this.enabled ||
      this.status.state === 'checking' ||
      this.status.state === 'downloading' ||
      this.status.state === 'downloaded'
    ) {
      return this.getStatus();
    }
    this.apply({ type: 'checking' });
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result && this.getStatus().state === 'checking') {
        this.apply({ type: 'error', message: 'Update checks are not available.' });
      }
    } catch (error) {
      this.apply({ type: 'error', message: errorMessage(error) });
    }
    return this.getStatus();
  }

  download(): UpdateStatus {
    if (!this.enabled || this.status.state !== 'available') return this.getStatus();
    this.apply({ type: 'downloading', percent: 0 });
    void Promise.resolve()
      .then(() => autoUpdater.downloadUpdate())
      .catch((error) => this.apply({ type: 'error', message: errorMessage(error) }));
    return this.getStatus();
  }

  install(): boolean {
    if (!this.enabled || this.status.state !== 'downloaded') return false;
    autoUpdater.quitAndInstall(false, true);
    return true;
  }

  private apply(event: UpdateEvent): void {
    this.status = applyUpdateEvent(this.status, event);
    this.onStatusChange?.(this.getStatus());
  }
}

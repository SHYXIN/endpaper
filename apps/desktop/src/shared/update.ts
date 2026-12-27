export const UPDATE_STATES = [
  'idle',
  'checking',
  'available',
  'not-available',
  'downloading',
  'downloaded',
  'error',
] as const;

export type UpdateState = (typeof UPDATE_STATES)[number];

export interface UpdateStatus {
  state: UpdateState;
  currentVersion: string;
  enabled: boolean;
  version?: string;
  percent?: number;
  error?: string;
}

export type UpdateEvent =
  | { type: 'checking' }
  | { type: 'available'; version: string }
  | { type: 'not-available' }
  | { type: 'downloading'; percent?: number }
  | { type: 'downloaded'; version?: string }
  | { type: 'error'; message: string };

export function initialUpdateStatus(currentVersion: string, enabled: boolean): UpdateStatus {
  return { state: 'idle', currentVersion, enabled };
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function applyUpdateEvent(status: UpdateStatus, event: UpdateEvent): UpdateStatus {
  switch (event.type) {
    case 'checking':
      return { state: 'checking', currentVersion: status.currentVersion, enabled: status.enabled };
    case 'available':
      return {
        ...status,
        state: 'available',
        version: event.version,
        percent: undefined,
        error: undefined,
      };
    case 'not-available':
      return {
        ...status,
        state: 'not-available',
        version: undefined,
        percent: undefined,
        error: undefined,
      };
    case 'downloading': {
      const percent =
        event.percent === undefined || !Number.isFinite(event.percent)
          ? status.percent ?? 0
          : clampPercent(event.percent);
      return { ...status, state: 'downloading', percent, error: undefined };
    }
    case 'downloaded':
      return {
        ...status,
        state: 'downloaded',
        version: event.version ?? status.version,
        percent: 100,
        error: undefined,
      };
    case 'error':
      return {
        ...status,
        state: 'error',
        error: event.message || 'Unknown update error',
        percent: undefined,
      };
  }
}

export function canCheckForUpdates(status: UpdateStatus): boolean {
  return (
    status.enabled &&
    status.state !== 'checking' &&
    status.state !== 'downloading' &&
    status.state !== 'downloaded'
  );
}

export function canDownloadUpdate(status: UpdateStatus): boolean {
  return status.enabled && status.state === 'available';
}

export function canInstallUpdate(status: UpdateStatus): boolean {
  return status.enabled && status.state === 'downloaded';
}

import { describe, expect, it } from 'vitest';
import {
  applyUpdateEvent,
  canCheckForUpdates,
  canDownloadUpdate,
  canInstallUpdate,
  initialUpdateStatus,
  UPDATE_STATES,
  type UpdateStatus,
} from '../src/shared/update';

describe('update status state machine', () => {
  it('starts idle with the seven supported statuses defined', () => {
    expect(UPDATE_STATES).toEqual([
      'idle',
      'checking',
      'available',
      'not-available',
      'downloading',
      'downloaded',
      'error',
    ]);
    expect(initialUpdateStatus('0.2.0-alpha.1', false)).toEqual({
      state: 'idle',
      currentVersion: '0.2.0-alpha.1',
      enabled: false,
    });
    expect(initialUpdateStatus('0.2.0-alpha.1', true).enabled).toBe(true);
  });

  it('maps a normal check, download and ready-to-install sequence without mutating prior states', () => {
    const idle = initialUpdateStatus('0.2.0-alpha.1', true);
    const checking = applyUpdateEvent(idle, { type: 'checking' });
    const available = applyUpdateEvent(checking, { type: 'available', version: '0.2.0-alpha.2' });
    const downloading = applyUpdateEvent(available, { type: 'downloading', percent: 42.4 });
    const downloaded = applyUpdateEvent(downloading, { type: 'downloaded', version: '0.2.0-alpha.2' });

    expect(checking).toMatchObject({ state: 'checking', enabled: true });
    expect(available).toMatchObject({ state: 'available', version: '0.2.0-alpha.2' });
    expect(downloading).toMatchObject({
      state: 'downloading',
      version: '0.2.0-alpha.2',
      percent: 42.4,
    });
    expect(downloaded).toMatchObject({
      state: 'downloaded',
      version: '0.2.0-alpha.2',
      percent: 100,
    });
    expect(idle.state).toBe('idle');
    expect(available.state).toBe('available');
    expect(checking.version).toBeUndefined();
  });

  it('maps not-available and error states and clears stale progress', () => {
    const downloading: UpdateStatus = {
      state: 'downloading',
      currentVersion: '0.2.0-alpha.1',
      enabled: true,
      version: '0.2.0-alpha.2',
      percent: 81,
    };
    const error = applyUpdateEvent(downloading, { type: 'error', message: 'network offline' });
    expect(error).toMatchObject({
      state: 'error',
      error: 'network offline',
      version: '0.2.0-alpha.2',
    });
    expect(error.percent).toBeUndefined();
    expect(applyUpdateEvent(error, { type: 'error', message: '' }).error).toBe('Unknown update error');
    expect(applyUpdateEvent(error, { type: 'not-available' })).toMatchObject({
      state: 'not-available',
      error: undefined,
      version: undefined,
      percent: undefined,
    });
  });

  it('clamps progress values and retains the last useful percentage when progress is invalid', () => {
    const base = applyUpdateEvent(
      initialUpdateStatus('0.2.0-alpha.1', true),
      { type: 'available', version: '0.2.0-alpha.2' },
    );
    expect(applyUpdateEvent(base, { type: 'downloading', percent: 123 }).percent).toBe(100);
    expect(applyUpdateEvent(base, { type: 'downloading', percent: -4 }).percent).toBe(0);
    const started = applyUpdateEvent(base, { type: 'downloading', percent: 20 });
    expect(applyUpdateEvent(started, { type: 'downloading', percent: Number.NaN }).percent).toBe(20);
    expect(applyUpdateEvent(started, { type: 'downloading' }).percent).toBe(20);
  });

  it('enables only the actions that match the current state', () => {
    const disabled = initialUpdateStatus('0.2.0-alpha.1', false);
    expect(canCheckForUpdates(disabled)).toBe(false);
    expect(canDownloadUpdate(disabled)).toBe(false);
    expect(canInstallUpdate(disabled)).toBe(false);

    const idle = initialUpdateStatus('0.2.0-alpha.1', true);
    expect(canCheckForUpdates(idle)).toBe(true);
    expect(canDownloadUpdate(idle)).toBe(false);
    expect(canInstallUpdate(idle)).toBe(false);

    const checking = applyUpdateEvent(idle, { type: 'checking' });
    expect(canCheckForUpdates(checking)).toBe(false);

    const available = applyUpdateEvent(checking, { type: 'available', version: '0.2.0-alpha.2' });
    expect(canCheckForUpdates(available)).toBe(true);
    expect(canDownloadUpdate(available)).toBe(true);
    expect(canInstallUpdate(available)).toBe(false);

    const downloading = applyUpdateEvent(available, { type: 'downloading', percent: 10 });
    expect(canCheckForUpdates(downloading)).toBe(false);
    expect(canDownloadUpdate(downloading)).toBe(false);
    expect(canInstallUpdate(downloading)).toBe(false);

    const downloaded = applyUpdateEvent(downloading, { type: 'downloaded' });
    expect(canCheckForUpdates(downloaded)).toBe(false);
    expect(canDownloadUpdate(downloaded)).toBe(false);
    expect(canInstallUpdate(downloaded)).toBe(true);

    const error = applyUpdateEvent(downloaded, { type: 'error', message: 'failed' });
    expect(canCheckForUpdates(error)).toBe(true);
    expect(canDownloadUpdate(error)).toBe(false);
    expect(canInstallUpdate(error)).toBe(false);
  });
});

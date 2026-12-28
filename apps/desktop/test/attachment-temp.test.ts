import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AttachmentTempFiles,
  DEFAULT_ATTACHMENT_TEMP_TTL_MS,
  cleanupStaleAttachmentFiles,
  isManagedAttachmentTempFile,
  newAttachmentTempPath,
  newAttachmentUploadPath,
  resolveAttachmentTempDir,
  resolveAttachmentTempTtlMs,
  safeAttachmentFileName,
} from '../src/main/attachment-temp';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-temp-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const UUID_A = '11111111-1111-1111-1111-111111111111';
const UUID_B = '22222222-2222-2222-2222-222222222222';

describe('attachment temp configuration', () => {
  it('uses the OS temp directory unless ENDPAPER_ATTACHMENT_TEMP_DIR is set', () => {
    expect(resolveAttachmentTempDir({})).toBe(path.join(tmpdir(), 'endpaper-attachments'));
    expect(resolveAttachmentTempDir({ ENDPAPER_ATTACHMENT_TEMP_DIR: '' })).toBe(
      path.join(tmpdir(), 'endpaper-attachments'),
    );
    expect(resolveAttachmentTempDir({ ENDPAPER_ATTACHMENT_TEMP_DIR: dir })).toBe(path.resolve(dir));
  });

  it('defaults the TTL to one hour and accepts a non-negative ENDPAPER_ATTACHMENT_TEMP_TTL_MS', () => {
    expect(resolveAttachmentTempTtlMs({})).toBe(DEFAULT_ATTACHMENT_TEMP_TTL_MS);
    expect(DEFAULT_ATTACHMENT_TEMP_TTL_MS).toBe(60 * 60 * 1000);
    expect(resolveAttachmentTempTtlMs({ ENDPAPER_ATTACHMENT_TEMP_TTL_MS: '2500' })).toBe(2500);
    expect(resolveAttachmentTempTtlMs({ ENDPAPER_ATTACHMENT_TEMP_TTL_MS: '0' })).toBe(0);
    expect(resolveAttachmentTempTtlMs({ ENDPAPER_ATTACHMENT_TEMP_TTL_MS: '-5' })).toBe(DEFAULT_ATTACHMENT_TEMP_TTL_MS);
    expect(resolveAttachmentTempTtlMs({ ENDPAPER_ATTACHMENT_TEMP_TTL_MS: 'soon' })).toBe(DEFAULT_ATTACHMENT_TEMP_TTL_MS);
  });

  it('sanitizes file names and creates uuid-prefixed, managed paths', () => {
    expect(safeAttachmentFileName('..\\..\\weird<name>.txt')).toBe('weird_name_.txt');
    expect(safeAttachmentFileName('../../../dir/ok file.pdf')).toBe('ok file.pdf');
    expect(safeAttachmentFileName('')).toBe('attachment');
    expect(safeAttachmentFileName('...')).toBe('attachment');
    const tempPath = newAttachmentTempPath(dir, 'report.bin');
    expect(path.dirname(tempPath)).toBe(dir);
    expect(isManagedAttachmentTempFile(path.basename(tempPath))).toBe(true);
    expect(path.basename(tempPath).endsWith('-report.bin')).toBe(true);
    expect(isManagedAttachmentTempFile(path.basename(newAttachmentUploadPath(dir)))).toBe(true);
    expect(isManagedAttachmentTempFile('notes.txt')).toBe(false);
    expect(isManagedAttachmentTempFile('11111111-1111-1111-1111-111111111111')).toBe(false);
  });
});

describe('stale temp cleanup', () => {
  it('removes only old managed files and leaves new files, unrelated files and directories alone', () => {
    const oldManaged = path.join(dir, `${UUID_A}-old.bin`);
    const newManaged = path.join(dir, `${UUID_B}-new.bin`);
    const oldUpload = path.join(dir, `.upload-${UUID_A}.part`);
    const unrelated = path.join(dir, 'notes.txt');
    const managedDirectory = path.join(dir, `${UUID_B}-dir`);
    for (const filePath of [oldManaged, newManaged, oldUpload, unrelated]) writeFileSync(filePath, 'x');
    mkdirSync(managedDirectory);
    const past = new Date(Date.now() - 60_000);
    for (const filePath of [oldManaged, oldUpload, unrelated, managedDirectory]) utimesSync(filePath, past, past);

    const removed = cleanupStaleAttachmentFiles(dir, 1000, Date.now());
    expect(removed.sort()).toEqual([oldManaged, oldUpload].sort());
    expect(existsSync(oldManaged)).toBe(false);
    expect(existsSync(oldUpload)).toBe(false);
    expect(existsSync(newManaged)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(managedDirectory)).toBe(true);
    expect(cleanupStaleAttachmentFiles(path.join(dir, 'missing'), 1000, Date.now())).toEqual([]);
  });

  it('schedules a tracked temp file for automatic removal after the TTL', async () => {
    const manager = new AttachmentTempFiles(dir, 40);
    const filePath = newAttachmentTempPath(dir, 'scheduled.txt');
    writeFileSync(filePath, 'temporary');
    manager.track(filePath);
    expect(existsSync(filePath)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(filePath)).toBe(false);
  });

  it('removes every tracked temp file on window close or quit', () => {
    const manager = new AttachmentTempFiles(dir, 60 * 60 * 1000);
    const first = newAttachmentTempPath(dir, 'first.txt');
    const second = newAttachmentTempPath(dir, 'second.txt');
    writeFileSync(first, 'one');
    writeFileSync(second, 'two');
    manager.track(first);
    manager.track(second);
    manager.cleanupAll();
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    manager.cleanupAll();
  });

  it('removes a zero-TTL file as soon as it is tracked', () => {
    const manager = new AttachmentTempFiles(dir, 0);
    const filePath = newAttachmentTempPath(dir, 'now.txt');
    writeFileSync(filePath, 'x');
    manager.track(filePath);
    expect(existsSync(filePath)).toBe(false);
  });

  it('sweeps stale files on startup', () => {
    const manager = new AttachmentTempFiles(dir, 1000);
    const oldFile = path.join(dir, `${UUID_A}-startup-old.bin`);
    writeFileSync(oldFile, 'x');
    const past = new Date(Date.now() - 60_000);
    utimesSync(oldFile, past, past);
    expect(manager.cleanupStale()).toEqual([oldFile]);
    expect(existsSync(oldFile)).toBe(false);
  });
});

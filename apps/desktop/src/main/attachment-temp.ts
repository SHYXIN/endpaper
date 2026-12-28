import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ATTACHMENT_TEMP_TTL_MS = 60 * 60 * 1000;
export const ATTACHMENT_TEMP_DIR_NAME = 'endpaper-attachments';
const UUID_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/;
const UPLOAD_FILE_PATTERN =
  /^\.upload-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;

/** Temp directory for opened attachment copies. `ENDPAPER_ATTACHMENT_TEMP_DIR` overrides it. */
export function resolveAttachmentTempDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.ENDPAPER_ATTACHMENT_TEMP_DIR ?? '').trim();
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), ATTACHMENT_TEMP_DIR_NAME);
}

/** How long an opened attachment copy lives. `ENDPAPER_ATTACHMENT_TEMP_TTL_MS` overrides the 1 hour default. */
export function resolveAttachmentTempTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ENDPAPER_ATTACHMENT_TEMP_TTL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_ATTACHMENT_TEMP_TTL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_ATTACHMENT_TEMP_TTL_MS;
}

/** Only files this app creates (uuid-prefixed copies and upload staging parts) are cleanup candidates. */
export function isManagedAttachmentTempFile(name: string): boolean {
  return UUID_FILE_PATTERN.test(name) || UPLOAD_FILE_PATTERN.test(name);
}

/** Remove directory parts and characters that are invalid in Windows file names. */
export function safeAttachmentFileName(fileName: string): string {
  const base = path.win32.basename(fileName.replace(/\//g, '\\'));
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment';
  return cleaned;
}

export function newAttachmentTempPath(dir: string, fileName: string): string {
  return path.join(dir, `${randomUUID()}-${safeAttachmentFileName(fileName)}`);
}

export function newAttachmentUploadPath(dir: string): string {
  return path.join(dir, `.upload-${randomUUID()}.part`);
}

/**
 * Delete managed temp files older than the TTL. Unrelated files, directories
 * and symlinks inside the directory are left alone. Missing directories and
 * vanishing files are not errors.
 */
export function cleanupStaleAttachmentFiles(dir: string, ttlMs: number, now = Date.now()): string[] {
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of entries) {
    if (!isManagedAttachmentTempFile(name)) continue;
    const fullPath = path.join(dir, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs < ttlMs) continue;
      rmSync(fullPath, { force: true });
      removed.push(fullPath);
    } catch {
      // The file vanished or another process is already removing it.
    }
  }
  return removed;
}

/** Tracks temp files opened in this process and removes them after the TTL or on shutdown. */
export class AttachmentTempFiles {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly tracked = new Set<string>();

  constructor(
    readonly dir: string,
    readonly ttlMs: number,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  track(filePath: string): void {
    this.clearTimer(filePath);
    if (this.ttlMs <= 0) {
      this.remove(filePath);
      return;
    }
    this.tracked.add(filePath);
    this.schedule(filePath, this.ttlMs);
  }

  private schedule(filePath: string, delayMs: number): void {
    const timer = setTimeout(() => this.remove(filePath), delayMs);
    timer.unref?.();
    this.timers.set(filePath, timer);
  }

  private clearTimer(filePath: string): void {
    const timer = this.timers.get(filePath);
    if (timer) clearTimeout(timer);
    this.timers.delete(filePath);
  }

  remove(filePath: string): void {
    this.clearTimer(filePath);
    try {
      rmSync(filePath, { force: true });
      this.tracked.delete(filePath);
    } catch {
      // A viewer may still hold the file open. Keep it tracked and retry later.
      if (this.ttlMs > 0) {
        this.tracked.add(filePath);
        this.schedule(filePath, Math.min(this.ttlMs, 60_000));
      }
    }
  }

  /** Remove every tracked temp file (window close, app quit). */
  cleanupAll(): void {
    for (const filePath of new Set([...this.tracked, ...this.timers.keys()])) this.remove(filePath);
  }

  /** Startup sweep: remove managed files older than the configured TTL. */
  cleanupStale(now = Date.now()): string[] {
    return cleanupStaleAttachmentFiles(this.dir, this.ttlMs, now);
  }
}

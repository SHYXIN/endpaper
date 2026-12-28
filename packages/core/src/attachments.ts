import type { AttachmentSpec } from './types.js';

/** Largest attachment the blob store accepts, in bytes. */
export const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024;
/** Legacy version 1 blocks keep the old inline base64 limit. */
export const MAX_INLINE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_FILE_NAME_LENGTH = 200;
export const DEFAULT_ATTACHMENT_MIME_TYPE = 'application/octet-stream';
/** Size of one `attachment_blob_chunks` row. Multi-chunk files stream in these units. */
export const ATTACHMENT_BLOB_CHUNK_BYTES = 1024 * 1024;
export const ATTACHMENT_BLOB_ID_LENGTH = 64;
/** Images above this size show a file card without an inline preview. */
export const MAX_ATTACHMENT_PREVIEW_BYTES = 64 * 1024 * 1024;

export type { AttachmentSpec } from './types.js';

/** True for a lowercase SHA-256 hex blob id. */
export function isValidAttachmentBlobId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function decodedBase64Length(data: string): number {
  if (data.length === 0) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

// A character loop avoids the V8 regexp stack limit on multi-megabyte base64.
export function isValidBase64(data: string): boolean {
  if (data.length % 4 !== 0) return false;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bodyLength = data.length - padding;
  for (let index = 0; index < bodyLength; index += 1) {
    const code = data.charCodeAt(index);
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!valid) return false;
  }
  for (let index = bodyLength; index < data.length; index += 1) {
    if (data.charCodeAt(index) !== 61) return false;
  }
  return true;
}

/**
 * Parse the JSON stored in an attachment block. Version 1 is the legacy inline
 * base64 form (at most 5 MB). Version 2 is a small reference into the SQLite
 * blob store: `{ version: 2, fileName, mimeType, blobId, size }`. Invalid JSON,
 * a wrong or unknown shape, extra fields, an invalid base64 payload, an invalid
 * blob id, or a size outside the cap returns null. File names and mime types
 * are trimmed and the result uses the canonical key order, so
 * `attachmentText(parseAttachment(text))` is the stored form.
 */
export function parseAttachment(text: string): AttachmentSpec | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.fileName !== 'string') return null;
  const fileName = raw.fileName.trim();
  if (fileName.length === 0 || fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH) return null;
  if (typeof raw.mimeType !== 'string') return null;
  const mimeType = raw.mimeType.trim();
  if (mimeType.length === 0) return null;
  const keys = Object.keys(raw).sort();
  if (raw.version === 1) {
    if (!keys.includes('data') || keys.some((key) => !['version', 'fileName', 'mimeType', 'data'].includes(key))) return null;
    if (typeof raw.data !== 'string') return null;
    const data = raw.data;
    if (!isValidBase64(data)) return null;
    const bytes = decodedBase64Length(data);
    if (!Number.isFinite(bytes) || bytes < 0 || bytes > MAX_INLINE_ATTACHMENT_BYTES) return null;
    return { version: 1, fileName, mimeType, data };
  }
  if (raw.version === 2) {
    if (keys.some((key) => !['version', 'fileName', 'mimeType', 'blobId', 'size'].includes(key))) return null;
    if (!isValidAttachmentBlobId(raw.blobId)) return null;
    if (typeof raw.size !== 'number' || !Number.isInteger(raw.size)) return null;
    if (raw.size < 0 || raw.size > MAX_ATTACHMENT_BYTES) return null;
    return { version: 2, fileName, mimeType, blobId: raw.blobId, size: raw.size };
  }
  return null;
}

/** Canonical JSON for one attachment, with a fixed key order. */
export function attachmentText(spec: AttachmentSpec): string {
  if (spec.version === 2) {
    return JSON.stringify({
      version: 2,
      fileName: spec.fileName,
      mimeType: spec.mimeType,
      blobId: spec.blobId,
      size: spec.size,
    });
  }
  return JSON.stringify({
    version: 1,
    fileName: spec.fileName,
    mimeType: spec.mimeType,
    data: spec.data,
  });
}

/** Number of stored bytes: the decoded inline payload or the blob size. */
export function attachmentByteLength(spec: AttachmentSpec): number {
  return spec.version === 2 ? spec.size : decodedBase64Length(String(spec.data ?? ''));
}

/** True when the mime type is an image type that can render in the preview. */
export function isImageAttachment(spec: AttachmentSpec): boolean {
  return typeof spec.mimeType === 'string' && spec.mimeType.trim().toLowerCase().startsWith('image/');
}

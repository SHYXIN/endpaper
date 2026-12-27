import type { AttachmentSpec } from './types.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_FILE_NAME_LENGTH = 200;
export const DEFAULT_ATTACHMENT_MIME_TYPE = 'application/octet-stream';

export type { AttachmentSpec } from './types.js';

function decodedBase64Length(data: string): number {
  if (data.length === 0) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

// A character loop avoids the V8 regexp stack limit on multi-megabyte base64.
function isValidBase64(data: string): boolean {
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
 * Parse the JSON stored in an attachment block. Invalid JSON, a wrong shape,
 * an invalid base64 payload, or data over the 5 MB cap returns null. File
 * names and mime types are trimmed and the result uses the canonical key
 * order, so `attachmentText(parseAttachment(text))` is the stored form.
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
  if (raw.version !== 1) return null;
  if (typeof raw.fileName !== 'string') return null;
  const fileName = raw.fileName.trim();
  if (fileName.length === 0 || fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH) return null;
  if (typeof raw.mimeType !== 'string') return null;
  const mimeType = raw.mimeType.trim();
  if (mimeType.length === 0) return null;
  if (typeof raw.data !== 'string') return null;
  const data = raw.data;
  if (!isValidBase64(data)) return null;
  const bytes = decodedBase64Length(data);
  if (!Number.isFinite(bytes) || bytes < 0 || bytes > MAX_ATTACHMENT_BYTES) return null;
  return { version: 1, fileName, mimeType, data };
}

/** Canonical JSON for one attachment, with a fixed key order. */
export function attachmentText(spec: AttachmentSpec): string {
  return JSON.stringify({
    version: spec.version,
    fileName: spec.fileName,
    mimeType: spec.mimeType,
    data: spec.data,
  });
}

/** Number of bytes the base64 `data` field decodes to. */
export function attachmentByteLength(spec: AttachmentSpec): number {
  return decodedBase64Length(String(spec.data ?? ''));
}

/** True when the mime type is an image type that can render through a data URL. */
export function isImageAttachment(spec: AttachmentSpec): boolean {
  return typeof spec.mimeType === 'string' && spec.mimeType.trim().toLowerCase().startsWith('image/');
}

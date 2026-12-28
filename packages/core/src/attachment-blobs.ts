import { createHash } from 'node:crypto';
import {
  ATTACHMENT_BLOB_CHUNK_BYTES,
  MAX_ATTACHMENT_BYTES,
  isValidAttachmentBlobId,
  isValidBase64,
} from './attachments.js';
import type { SyncSnapshotBlob } from './types.js';

/** SHA-256 hex of a blob. This is also the `attachment_blobs.id`. */
export function hashAttachmentBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Split a byte buffer into store chunks and base64-encode each chunk. */
export function encodeBlobChunks(bytes: Uint8Array): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_BLOB_CHUNK_BYTES) {
    chunks.push(Buffer.from(bytes.subarray(offset, offset + ATTACHMENT_BLOB_CHUNK_BYTES)).toString('base64'));
  }
  return chunks;
}

/** Build the snapshot/export form of one blob from already-decoded chunks. */
export function snapshotBlobFromChunks(
  id: string,
  size: number,
  createdAt: string,
  chunks: Uint8Array[],
): SyncSnapshotBlob {
  return {
    id,
    size,
    createdAt,
    chunks: chunks.map((chunk) => Buffer.from(chunk).toString('base64')),
  };
}

/**
 * Validate sync/version/export blob records. The id must be the SHA-256 of the
 * reassembled bytes, the size must equal the bytes, names must be unique, and
 * chunks must be canonical base64. Returns the records sorted by id.
 */
export function parseSnapshotBlobs(raw: unknown): SyncSnapshotBlob[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('Invalid attachment blob snapshot.');
  const seen = new Set<string>();
  const records: SyncSnapshotBlob[] = [];
  for (const candidate of raw) {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('Invalid attachment blob snapshot.');
    }
    const record = candidate as Record<string, unknown>;
    if (!isValidAttachmentBlobId(record.id) || seen.has(record.id)) {
      throw new Error('Invalid attachment blob snapshot.');
    }
    if (
      typeof record.size !== 'number' ||
      !Number.isInteger(record.size) ||
      record.size < 0 ||
      record.size > MAX_ATTACHMENT_BYTES
    ) {
      throw new Error('Invalid attachment blob snapshot.');
    }
    if (typeof record.createdAt !== 'string' || record.createdAt.length === 0) {
      throw new Error('Invalid attachment blob snapshot.');
    }
    if (!Array.isArray(record.chunks)) throw new Error('Invalid attachment blob snapshot.');
    const hash = createHash('sha256');
    let total = 0;
    const chunks: string[] = [];
    for (const chunk of record.chunks) {
      if (typeof chunk !== 'string' || !isValidBase64(chunk)) throw new Error('Invalid attachment blob snapshot.');
      const bytes = Buffer.from(chunk, 'base64');
      total += bytes.length;
      hash.update(bytes);
      chunks.push(chunk);
    }
    if (total !== record.size) throw new Error('Invalid attachment blob snapshot.');
    if ((record.size === 0) !== (chunks.length === 0)) throw new Error('Invalid attachment blob snapshot.');
    if (hash.digest('hex') !== record.id) throw new Error('Attachment blob checksum mismatch.');
    seen.add(record.id);
    records.push({ id: record.id, size: record.size, createdAt: record.createdAt, chunks });
  }
  return records.sort((a, b) => a.id.localeCompare(b.id));
}

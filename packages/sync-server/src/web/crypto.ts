import { scrypt } from '@noble/hashes/scrypt.js';
import type { SyncSnapshotData } from '@endpaper/core';

/**
 * The encrypted snapshot envelope Endpaper stores on the sync server.
 * The browser owns the key derivation and AES-GCM decryption; the server
 * never sees the passphrase or the plaintext snapshot.
 */
export interface SyncEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

export const SYNC_SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, dkLen: 32 } as const;

const encoder = new TextEncoder();

export class SnapshotFormatError extends Error {
  constructor(message = 'The server returned an invalid encrypted snapshot.') {
    super(message);
    this.name = 'SnapshotFormatError';
  }
}

export class SnapshotDecryptError extends Error {
  constructor(message = 'Could not decrypt the snapshot. Check the passphrase and notebook id.') {
    super(message);
    this.name = 'SnapshotDecryptError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Derive the same 32-byte scrypt key as core `deriveSyncKey`, in the browser. */
export function deriveSyncKeyBytes(passphrase: string, notebookId: string): Uint8Array {
  return scrypt(encoder.encode(passphrase), encoder.encode(`endpaper-sync:${notebookId}`), { ...SYNC_SCRYPT_OPTIONS });
}

/** Base64 form of the derived key, comparable with core `deriveSyncKey`. */
export function deriveSyncKeyBase64(passphrase: string, notebookId: string): string {
  return bytesToBase64(deriveSyncKeyBytes(passphrase, notebookId));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/\s+/g, ''));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function isSyncEnvelope(value: unknown): value is SyncEnvelope {
  if (!isRecord(value)) return false;
  return (
    value.v === 1 &&
    value.alg === 'aes-256-gcm' &&
    typeof value.iv === 'string' &&
    value.iv.length > 0 &&
    typeof value.tag === 'string' &&
    value.tag.length > 0 &&
    typeof value.data === 'string' &&
    value.data.length > 0
  );
}

function isSnapshotData(value: unknown, notebookId: string): value is SyncSnapshotData {
  if (!isRecord(value)) return false;
  return (
    value.format === 'endpaper-sync-snapshot' &&
    value.version === 1 &&
    value.notebookId === notebookId &&
    Array.isArray(value.tags) &&
    Array.isArray(value.pages) &&
    Array.isArray(value.blocks) &&
    Array.isArray(value.entities) &&
    Array.isArray(value.opLog) &&
    Array.isArray(value.connections)
  );
}

/**
 * Decrypt an Endpaper sync envelope without any Node-only API.
 * AES-GCM returns ciphertext with the tag appended, and deflate is inflated
 * with DecompressionStream before the canonical JSON snapshot is parsed.
 */
export async function decryptSnapshotInBrowser(
  envelope: unknown,
  key: Uint8Array,
  notebookId: string,
): Promise<SyncSnapshotData> {
  if (!isSyncEnvelope(envelope)) throw new SnapshotFormatError();

  let plain: Uint8Array<ArrayBuffer>;
  try {
    const cryptoKey = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'AES-GCM' }, false, ['decrypt']);
    const data = base64ToBytes(envelope.data);
    const tag = base64ToBytes(envelope.tag);
    const ciphertext = new Uint8Array(new ArrayBuffer(data.length + tag.length));
    ciphertext.set(data, 0);
    ciphertext.set(tag, data.length);
    const decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64ToBytes(envelope.iv),
        additionalData: encoder.encode(notebookId),
        tagLength: 128,
      },
      cryptoKey,
      ciphertext,
    );
    plain = new Uint8Array(decrypted);
  } catch {
    throw new SnapshotDecryptError();
  }

  let snapshot: unknown;
  try {
    const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('deflate'));
    snapshot = JSON.parse(await new Response(stream).text()) as unknown;
  } catch {
    throw new SnapshotDecryptError('Could not read the decrypted snapshot. It may be damaged.');
  }

  if (!isSnapshotData(snapshot, notebookId)) {
    throw new SnapshotDecryptError('The decrypted snapshot is not valid for this notebook.');
  }
  if (!Array.isArray((snapshot as { comments?: unknown }).comments)) {
    return { ...snapshot, comments: [] };
  }
  return snapshot;
}

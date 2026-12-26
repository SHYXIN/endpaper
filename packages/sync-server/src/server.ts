import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SyncServerOptions {
  dataFile: string;
  token?: string;
  tokens?: Record<string, '*' | string[]>;
  tls?: { cert: string | Buffer; key: string | Buffer };
  host?: string;
  port?: number;
}

export interface SyncServerHandle {
  server: Server | HttpsServer;
  url: string;
  port: number;
  dataFile: string;
  close: () => Promise<void>;
}

interface SnapshotRow {
  notebook_id: string;
  revision: number;
  device_id: string;
  updated_at: string;
  envelope_json: string;
}

const NOTEBOOK_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MAX_BODY = 8 * 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function openStore(dataFile: string): DatabaseSync {
  if (dataFile !== ':memory:') mkdirSync(path.dirname(path.resolve(dataFile)), { recursive: true });
  const db = new DatabaseSync(dataFile);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      notebook_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      PRIMARY KEY (notebook_id, revision)
    );
  `);
  return db;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validEnvelope(value: unknown): value is Record<string, unknown> {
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = await readBody(req);
  if (!text.trim()) throw new HttpError(400, 'Request body must be JSON');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

export async function createSyncServer(options: SyncServerOptions): Promise<SyncServerHandle> {
  const dataFile = options.dataFile;
  const token = options.token?.trim() || '';
  const tokens = options.tokens && Object.keys(options.tokens).length > 0 ? options.tokens : null;
  const tls = options.tls ?? null;
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;
  const db = openStore(dataFile);
  const latestStmt = db.prepare(
    'SELECT notebook_id, revision, device_id, updated_at, envelope_json FROM snapshots WHERE notebook_id = ? ORDER BY revision DESC LIMIT 1',
  );
  const revisionStmt = db.prepare(
    'SELECT notebook_id, revision, device_id, updated_at, envelope_json FROM snapshots WHERE notebook_id = ? AND revision = ?',
  );
  const insertStmt = db.prepare(
    'INSERT INTO snapshots (notebook_id, revision, device_id, updated_at, envelope_json) VALUES (?, ?, ?, ?, ?)',
  );
  const latestRow = (id: string): SnapshotRow | undefined =>
    latestStmt.get(id) as unknown as SnapshotRow | undefined;

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'endpaper-sync', version: '0.2.0-alpha.0' });
      return;
    }

    const match = pathname.match(/^\/v1\/notebooks\/([^/]+)(?:\/(latest)|\/revisions\/(\d+))?$/);
    if (!match) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    let notebookId: string;
    try {
      notebookId = decodeURIComponent(match[1]);
    } catch {
      sendJson(res, 400, { error: 'bad_request', message: 'Invalid notebook id encoding' });
      return;
    }
    if (!NOTEBOOK_ID.test(notebookId)) {
      sendJson(res, 400, { error: 'bad_request', message: 'Invalid notebook id' });
      return;
    }
    if (token || tokens) {
      const authorization = req.headers.authorization ?? '';
      const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
      let allowed = false;
      let known = false;
      if (token && bearer === token) allowed = true;
      if (tokens && bearer && Object.prototype.hasOwnProperty.call(tokens, bearer)) {
        known = true;
        const scope = tokens[bearer];
        if (scope === '*' || (Array.isArray(scope) && scope.includes(notebookId))) allowed = true;
      }
      if (!allowed) {
        if (known) sendJson(res, 403, { error: 'forbidden', message: 'Token is not allowed for this notebook' });
        else sendJson(res, 401, { error: 'unauthorized', message: 'Missing or invalid bearer token' });
        return;
      }
    }
    const wantsLatest = Boolean(match[2]);
    const revisionParam = match[3] ? Number(match[3]) : null;

    if (method === 'GET' && (wantsLatest || revisionParam !== null)) {
      const row = revisionParam !== null ? (revisionStmt.get(notebookId, revisionParam) as unknown as SnapshotRow | undefined) : latestRow(notebookId);
      if (!row) {
        sendJson(res, 404, { error: 'not_found', message: 'No snapshot stored for this notebook' });
        return;
      }
      sendJson(res, 200, {
        notebookId,
        revision: row.revision,
        deviceId: row.device_id,
        updatedAt: row.updated_at,
        envelope: JSON.parse(row.envelope_json),
      });
      return;
    }

    if (method === 'GET') {
      const row = latestRow(notebookId);
      if (!row) {
        sendJson(res, 200, { notebookId, revision: 0 });
        return;
      }
      sendJson(res, 200, {
        notebookId,
        revision: row.revision,
        deviceId: row.device_id,
        updatedAt: row.updated_at,
      });
      return;
    }

    if (method === 'PUT' && !wantsLatest && revisionParam === null) {
      const body = await readJson(req);
      if (!isRecord(body)) throw new HttpError(400, 'Request body must be an object');
      const baseRevision = body.baseRevision;
      const deviceId = body.deviceId;
      const force = body.force === true;
      if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0) {
        throw new HttpError(400, 'baseRevision must be a non-negative integer');
      }
      if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 120) {
        throw new HttpError(400, 'deviceId must be a non-empty string up to 120 characters');
      }
      if (!validEnvelope(body.envelope)) {
        throw new HttpError(400, 'envelope must be an encrypted snapshot envelope');
      }
      const current = latestRow(notebookId);
      const currentRevision = current?.revision ?? 0;
      if (!force && baseRevision !== currentRevision) {
        sendJson(res, 409, {
          error: 'conflict',
          message: 'Remote revision changed',
          currentRevision,
        });
        return;
      }
      const revision = currentRevision + 1;
      const updatedAt = new Date().toISOString();
      insertStmt.run(notebookId, revision, deviceId.trim(), updatedAt, JSON.stringify(body.envelope));
      sendJson(res, currentRevision === 0 ? 201 : 200, {
        notebookId,
        revision,
        deviceId: deviceId.trim(),
        updatedAt,
      });
      return;
    }

    sendJson(res, 405, { error: 'method_not_allowed' });
  };

  const nodeHandler = (req: IncomingMessage, res: ServerResponse) => {
    handler(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: 'bad_request', message: error.message });
        return;
      }
      sendJson(res, 500, { error: 'internal_error', message: error instanceof Error ? error.message : String(error) });
    });
  };
  const server = tls ? createHttpsServer({ cert: tls.cert, key: tls.key }, nodeHandler) : createServer(nodeHandler);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return {
    server,
    port: actualPort,
    url: `${tls ? 'https' : 'http'}://${shownHost}:${actualPort}`,
    dataFile,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
          resolve();
        });
      }),
  };
}

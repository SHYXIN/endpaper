import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountsStore, ensureAccountsSchema, shareLinkStatus } from './accounts.js';
import { HttpError } from './http.js';
import { shareLandingHtml, shareUnavailableHtml } from './share-page.js';
import { accountsUiHtml } from './ui.js';
import { readWebAppAsset, WEB_APP_ASSETS, WEB_APP_CSP, type WebAppAsset } from './web-app.js';

export interface SyncServerOptions {
  dataFile: string;
  token?: string;
  tokens?: Record<string, '*' | string[]>;
  tls?: { cert: string | Buffer; key: string | Buffer };
  host?: string;
  port?: number;
  accounts?: boolean;
  /** Interval for SSE keepalive comments. Defaults to 15000 ms. */
  heartbeatMs?: number;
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
const PRUNE_MAX_KEEP = 1000;

function openStore(dataFile: string, accounts: boolean): DatabaseSync {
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
  if (accounts) ensureAccountsSchema(db);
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

function sendMethodNotAllowed(res: ServerResponse, allowed: string[]): void {
  res.setHeader('Allow', allowed.join(', '));
  sendJson(res, 405, { error: 'method_not_allowed', message: 'Method not allowed' });
}

function sendHtml(res: ServerResponse, html: string, status = 200): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });
  res.end(html);
}

function sendWebAppAsset(res: ServerResponse, asset: WebAppAsset): void {
  const body = readWebAppAsset(asset);
  const headers: Record<string, string | number> = {
    'content-type': asset.contentType,
    'content-length': body.length,
    'cache-control': asset.cacheControl,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  if (asset.html) {
    headers['content-security-policy'] = WEB_APP_CSP;
    headers['x-frame-options'] = 'DENY';
  }
  if (asset.serviceWorkerAllowed) headers['service-worker-allowed'] = asset.serviceWorkerAllowed;
  res.writeHead(200, headers);
  res.end(body);
}

function readBearer(req: IncomingMessage): string {
  const authorization = req.headers.authorization ?? '';
  return authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
}

function requestOrigin(req: IncomingMessage): string {
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (!host) return '';
  const encrypted = Boolean((req.socket as { encrypted?: boolean }).encrypted);
  const forwardedHeader = req.headers['x-forwarded-proto'];
  const forwarded = Array.isArray(forwardedHeader) ? forwardedHeader[0] : forwardedHeader;
  const protocol = encrypted || forwarded?.split(',')[0]?.trim().toLowerCase() === 'https' ? 'https' : 'http';
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return '';
  }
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

function decodeSegment(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `Invalid ${label} encoding`);
  }
}

function notebookIdFromSegment(raw: string): string {
  const notebookId = decodeSegment(raw, 'notebook id');
  if (!NOTEBOOK_ID.test(notebookId)) throw new HttpError(400, 'Invalid notebook id');
  return notebookId;
}

function requireObjectBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new HttpError(400, 'Request body must be an object');
  return value;
}

async function handleAccountsApi(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  accounts: AccountsStore,
): Promise<void> {
  const requireSession = () => {
    const bearer = readBearer(req);
    const user = bearer ? accounts.authenticate(bearer) : null;
    if (!user) throw new HttpError(401, 'Missing or invalid session token');
    return user;
  };

  if (pathname === '/api/register') {
    if (method !== 'POST') return sendMethodNotAllowed(res, ['POST']);
    const body = requireObjectBody(await readJson(req));
    sendJson(res, 201, accounts.register(body.username, body.password));
    return;
  }

  if (pathname === '/api/login') {
    if (method !== 'POST') return sendMethodNotAllowed(res, ['POST']);
    const body = requireObjectBody(await readJson(req));
    sendJson(res, 200, accounts.login(body.username, body.password));
    return;
  }

  if (pathname === '/api/logout') {
    if (method !== 'POST') return sendMethodNotAllowed(res, ['POST']);
    const bearer = readBearer(req);
    const user = bearer ? accounts.authenticate(bearer) : null;
    if (!user) throw new HttpError(401, 'Missing or invalid session token');
    accounts.logout(bearer);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/me') {
    if (method !== 'GET') return sendMethodNotAllowed(res, ['GET']);
    const user = requireSession();
    sendJson(res, 200, { user, memberships: accounts.membershipsFor(user.id) });
    return;
  }

  let match = pathname.match(/^\/api\/notebooks\/([^/]+)\/claim$/);
  if (match) {
    if (method !== 'POST') return sendMethodNotAllowed(res, ['POST']);
    const user = requireSession();
    const notebookId = notebookIdFromSegment(match[1]);
    const result = accounts.claim(notebookId, user.id);
    sendJson(res, result.created ? 201 : 200, result.membership);
    return;
  }

  match = pathname.match(/^\/api\/notebooks\/([^/]+)\/members$/);
  if (match) {
    if (method !== 'GET') return sendMethodNotAllowed(res, ['GET']);
    const user = requireSession();
    const notebookId = notebookIdFromSegment(match[1]);
    sendJson(res, 200, accounts.listMembers(notebookId, user.id));
    return;
  }

  match = pathname.match(/^\/api\/notebooks\/([^/]+)\/members\/([^/]+)$/);
  if (match) {
    if (method !== 'PATCH' && method !== 'DELETE') return sendMethodNotAllowed(res, ['PATCH', 'DELETE']);
    const user = requireSession();
    const notebookId = notebookIdFromSegment(match[1]);
    const targetId = decodeSegment(match[2], 'user id');
    if (!targetId) throw new HttpError(404, 'Notebook member not found');
    if (method === 'PATCH') {
      const body = requireObjectBody(await readJson(req));
      sendJson(res, 200, accounts.setMemberRole(notebookId, user.id, targetId, body.role));
      return;
    }
    accounts.removeMember(notebookId, user.id, targetId);
    sendJson(res, 200, { ok: true, notebookId, userId: targetId });
    return;
  }

  match = pathname.match(/^\/api\/notebooks\/([^/]+)\/invitations$/);
  if (match) {
    if (method !== 'POST') return sendMethodNotAllowed(res, ['POST']);
    const user = requireSession();
    const notebookId = notebookIdFromSegment(match[1]);
    const body = requireObjectBody(await readJson(req));
    sendJson(res, 201, accounts.createInvitation(notebookId, user.id, body.role));
    return;
  }

  match = pathname.match(/^\/api\/notebooks\/([^/]+)\/share-links$/);
  if (match) {
    if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(res, ['GET', 'POST']);
    const user = requireSession();
    const notebookId = notebookIdFromSegment(match[1]);
    if (method === 'GET') {
      sendJson(res, 200, accounts.listShareLinks(notebookId, user.id));
      return;
    }
    const body = requireObjectBody(await readJson(req));
    sendJson(res, 201, accounts.createShareLink(notebookId, user.id, body.role, body.expiresInDays));
    return;
  }

  match = pathname.match(/^\/api\/notebooks\/([^/]+)\/share-links\/([^/]+)$/);
  if (match) {
    if (method !== 'DELETE') return sendMethodNotAllowed(res, ['DELETE']);
    const user = requireSession();
    const notebookId = notebookIdFromSegment(match[1]);
    const linkId = decodeSegment(match[2], 'share link id');
    accounts.revokeShareLink(notebookId, user.id, linkId);
    sendJson(res, 200, { ok: true });
    return;
  }

  match = pathname.match(/^\/api\/invitations\/([^/]+)\/accept$/);
  if (match) {
    if (method !== 'POST') return sendMethodNotAllowed(res, ['POST']);
    const user = requireSession();
    const code = decodeSegment(match[1], 'invitation code');
    sendJson(res, 200, accounts.acceptInvitation(code, user.id));
    return;
  }

  sendJson(res, 404, { error: 'not_found', message: 'Unknown account endpoint' });
}

export async function createSyncServer(options: SyncServerOptions): Promise<SyncServerHandle> {
  const dataFile = options.dataFile;
  const token = options.token?.trim() || '';
  const tokens = options.tokens && Object.keys(options.tokens).length > 0 ? options.tokens : null;
  const tls = options.tls ?? null;
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;
  const accountsEnabled = options.accounts === true;
  const heartbeatMs =
    typeof options.heartbeatMs === 'number' && Number.isFinite(options.heartbeatMs) && options.heartbeatMs >= 10
      ? Math.floor(options.heartbeatMs)
      : 15000;
  const db = openStore(dataFile, accountsEnabled);
  const accounts = accountsEnabled ? new AccountsStore(db) : null;
  const latestStmt = db.prepare(
    'SELECT notebook_id, revision, device_id, updated_at, envelope_json FROM snapshots WHERE notebook_id = ? ORDER BY revision DESC LIMIT 1',
  );
  const revisionStmt = db.prepare(
    'SELECT notebook_id, revision, device_id, updated_at, envelope_json FROM snapshots WHERE notebook_id = ? AND revision = ?',
  );
  const insertStmt = db.prepare(
    'INSERT INTO snapshots (notebook_id, revision, device_id, updated_at, envelope_json) VALUES (?, ?, ?, ?, ?)',
  );
  const revisionsStmt = db.prepare('SELECT revision FROM snapshots WHERE notebook_id = ? ORDER BY revision DESC');
  const deleteRevisionStmt = db.prepare('DELETE FROM snapshots WHERE notebook_id = ? AND revision = ?');
  const latestRow = (id: string): SnapshotRow | undefined =>
    latestStmt.get(id) as unknown as SnapshotRow | undefined;
  // Deletes older revisions in one SQL transaction. The newest revision and the
  // newest `keep` revisions in total always survive.
  const pruneSnapshots = (id: string, keep: number) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const revisions = (revisionsStmt.all(id) as unknown as Array<{ revision: number }>).map((row) => row.revision);
      if (revisions.length === 0) {
        db.exec('COMMIT');
        return null;
      }
      const keepCount = Math.min(keep, revisions.length);
      const keptRevisions = revisions.slice(0, keepCount);
      const prunedRevisions = revisions.slice(keepCount).sort((a, b) => a - b);
      let pruned = 0;
      for (const revision of prunedRevisions) {
        pruned += Number(deleteRevisionStmt.run(id, revision).changes);
      }
      db.exec('COMMIT');
      return {
        kept: keptRevisions.length,
        pruned,
        latestRevision: revisions[0],
        oldestKeptRevision: keptRevisions[keptRevisions.length - 1],
        prunedRevisions,
      };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The original error is more useful than a rollback failure.
      }
      throw error;
    }
  };
  const eventClients = new Map<string, Set<ServerResponse>>();
  const heartbeatTimers = new Map<ServerResponse, ReturnType<typeof setInterval>>();

  const revisionFrame = (revision: number): string =>
    `event: revision\ndata: ${JSON.stringify({ revision })}\n\n`;

  const removeEventClient = (notebookId: string, res: ServerResponse): void => {
    const clients = eventClients.get(notebookId);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) eventClients.delete(notebookId);
    }
    const timer = heartbeatTimers.get(res);
    if (timer) {
      clearInterval(timer);
      heartbeatTimers.delete(res);
    }
  };

  const broadcastRevision = (notebookId: string, revision: number): void => {
    const clients = eventClients.get(notebookId);
    if (!clients) return;
    const frame = revisionFrame(revision);
    for (const res of [...clients]) {
      try {
        res.write(frame);
      } catch {
        removeEventClient(notebookId, res);
      }
    }
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'endpaper-sync', version: '0.2.0-alpha.1' });
      return;
    }

    if (pathname === '/app' || pathname.startsWith('/app/')) {
      if (method !== 'GET') {
        sendMethodNotAllowed(res, ['GET']);
        return;
      }
      const asset = WEB_APP_ASSETS[pathname];
      if (!asset) {
        sendJson(res, 404, { error: 'not_found', message: 'Unknown web app asset' });
        return;
      }
      try {
        sendWebAppAsset(res, asset);
      } catch {
        sendJson(res, 500, { error: 'internal_error', message: 'The web app assets are not built. Run pnpm build.' });
      }
      return;
    }

    if (pathname === '/ui') {
      if (!accountsEnabled) {
        sendJson(res, 404, { error: 'not_found', message: 'Accounts are not enabled on this server' });
        return;
      }
      if (method !== 'GET') {
        sendMethodNotAllowed(res, ['GET']);
        return;
      }
      sendHtml(res, accountsUiHtml);
      return;
    }

    if (accountsEnabled && method === 'GET' && pathname === '/') {
      res.writeHead(302, { location: '/ui', 'cache-control': 'no-store', 'content-length': '0' });
      res.end();
      return;
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      if (!accountsEnabled || !accounts) {
        sendJson(res, 404, { error: 'not_found', message: 'Accounts are not enabled on this server' });
        return;
      }
      await handleAccountsApi(req, res, method, pathname, accounts);
      return;
    }

    if (accountsEnabled && accounts && (pathname === '/share' || pathname.startsWith('/share/'))) {
      if (method !== 'GET') {
        sendMethodNotAllowed(res, ['GET']);
        return;
      }
      const shareMatch = pathname.match(/^\/share\/([^/]*)$/);
      let shareToken = '';
      if (shareMatch) {
        try {
          shareToken = decodeURIComponent(shareMatch[1]);
        } catch {
          shareToken = '';
        }
      }
      const share = shareToken ? accounts.getShareLinkByToken(shareToken) : null;
      if (!share) {
        sendHtml(res, shareUnavailableHtml('not-found'), 404);
        return;
      }
      const status = shareLinkStatus(share);
      if (status !== 'active') {
        sendHtml(res, shareUnavailableHtml(status), 410);
        return;
      }
      sendHtml(
        res,
        shareLandingHtml({
          notebookId: share.notebookId,
          role: share.role,
          expiresAt: share.expiresAt,
          token: shareToken,
          serverUrl: requestOrigin(req),
        }),
      );
      return;
    }

    const match = pathname.match(/^\/v1\/notebooks\/([^/]+)(?:\/(latest|events|prune)|\/revisions\/(\d+))?$/);
    if (!match) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const notebookId = notebookIdFromSegment(match[1]);
    const wantsPrune = match[2] === 'prune';

    if (accountsEnabled) {
      const bearer = readBearer(req);
      let legacyKnown = false;
      let legacyAllowed = false;
      if (token && bearer === token) legacyAllowed = true;
      if (tokens && bearer && Object.prototype.hasOwnProperty.call(tokens, bearer)) {
        legacyKnown = true;
        const scope = tokens[bearer];
        if (scope === '*' || (Array.isArray(scope) && scope.includes(notebookId))) legacyAllowed = true;
      }
      if (!legacyAllowed) {
        if (legacyKnown) {
          sendJson(res, 403, { error: 'forbidden', message: 'Token is not allowed for this notebook' });
          return;
        }
        const share = bearer && accounts ? accounts.getShareLinkByToken(bearer) : null;
        if (share) {
          if (shareLinkStatus(share) !== 'active') {
            sendJson(res, 401, { error: 'unauthorized', message: 'Missing or invalid bearer token' });
            return;
          }
          if (share.notebookId !== notebookId) {
            sendJson(res, 403, { error: 'forbidden', message: 'Share link is not valid for this notebook' });
            return;
          }
          if (wantsPrune) {
            sendJson(res, 403, { error: 'forbidden', message: 'Only a notebook owner can prune snapshot history' });
            return;
          }
          if (method === 'PUT' && share.role === 'viewer') {
            sendJson(res, 403, { error: 'forbidden', message: 'Viewers can read this notebook but cannot upload snapshots' });
            return;
          }
        } else {
          const user = bearer && accounts ? accounts.authenticate(bearer) : null;
          if (!user) {
            sendJson(res, 401, { error: 'unauthorized', message: 'Missing or invalid bearer token' });
            return;
          }
          const membership = accounts ? accounts.getMembership(notebookId, user.id) : null;
          if (!membership) {
            sendJson(res, 403, { error: 'forbidden', message: 'You are not a member of this notebook' });
            return;
          }
          if (wantsPrune && membership.role !== 'owner') {
            sendJson(res, 403, { error: 'forbidden', message: 'Only a notebook owner can prune snapshot history' });
            return;
          }
          if (method === 'PUT' && membership.role === 'viewer') {
            sendJson(res, 403, { error: 'forbidden', message: 'Viewers can read this notebook but cannot upload snapshots' });
            return;
          }
        }
      }
    } else if (token || tokens) {
      const bearer = readBearer(req);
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

    const wantsLatest = match[2] === 'latest';
    const revisionParam = match[3] ? Number(match[3]) : null;

    if (wantsPrune) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, ['POST']);
        return;
      }
      const body = requireObjectBody(await readJson(req));
      const keep = body.keep;
      if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 1 || keep > PRUNE_MAX_KEEP) {
        throw new HttpError(400, `keep must be an integer from 1 to ${PRUNE_MAX_KEEP}`);
      }
      const pruned = pruneSnapshots(notebookId, keep);
      if (!pruned) {
        sendJson(res, 404, { error: 'not_found', message: 'No snapshots stored for this notebook' });
        return;
      }
      sendJson(res, 200, { ok: true, ...pruned });
      return;
    }

    if (match[2] === 'events') {
      if (method !== 'GET') {
        sendMethodNotAllowed(res, ['GET']);
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      let clients = eventClients.get(notebookId);
      if (!clients) {
        clients = new Set<ServerResponse>();
        eventClients.set(notebookId, clients);
      }
      clients.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(': keepalive\n\n');
        } catch {
          removeEventClient(notebookId, res);
        }
      }, heartbeatMs);
      heartbeat.unref?.();
      heartbeatTimers.set(res, heartbeat);
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        removeEventClient(notebookId, res);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      res.write(revisionFrame(latestRow(notebookId)?.revision ?? 0));
      return;
    }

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
      broadcastRevision(notebookId, revision);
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
        sendJson(res, error.status, { error: error.code, message: error.message });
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
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          try {
            db.close();
          } catch {
            // ignore close errors
          }
          resolve();
        };
        server.close(() => {
          finish();
        });
        for (const [notebookId, clients] of eventClients) {
          for (const res of [...clients]) {
            try {
              res.end();
            } catch {
              // ignore a socket that already closed
            }
            removeEventClient(notebookId, res);
          }
        }
        eventClients.clear();
        // Server-Sent Events keep connections open. End them above, then close
        // any remaining keep-alive sockets so close() settles promptly.
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      }),
  };
}

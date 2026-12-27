import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { SseParser, watchSyncRevisions, type SyncWatchStatus } from '../src/index.js';

async function waitFor(condition: () => boolean, message: string, timeout = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

describe('SSE frame parser', () => {
  it('parses revision frames across chunks, ignores comments, joins multiline data and handles split CRLF', () => {
    const parser = new SseParser();
    expect(parser.push('event: revision\ndata: {"revision":')).toEqual([]);
    expect(parser.push('7}\n')).toEqual([]);
    expect(
      parser.push('\nevent: revision\r\ndata: {"revision":8}\r\n\r\n'),
    ).toEqual([
      { event: 'revision', data: '{"revision":7}' },
      { event: 'revision', data: '{"revision":8}' },
    ]);

    expect(parser.push(': keepalive\n\n')).toEqual([]);
    expect(parser.push('event: note\ndata: line one\ndata: line two\n\n')).toEqual([
      { event: 'note', data: 'line one\nline two' },
    ]);

    expect(parser.push('event: revision\r')).toEqual([]);
    expect(parser.push('\ndata: {"revision":9}\r\n\r\n')).toEqual([
      { event: 'revision', data: '{"revision":9}' },
    ]);

    expect(parser.push('id: 12\nretry: 500\nunknown: ignored\ndata: only data\n\n')).toEqual([
      { event: 'message', data: 'only data' },
    ]);
    // An incomplete frame waits for its blank line.
    expect(parser.push('event: revision\ndata: {"revision":10}\n')).toEqual([]);
    expect(parser.push('\n')).toEqual([{ event: 'revision', data: '{"revision":10}' }]);
  });
});

describe('sync watcher', () => {
  it('authenticates, delivers initial and later revisions, and stops receiving after stop()', async () => {
    const requests: Array<{ url: string; authorization: string }> = [];
    const streams: ServerResponse[] = [];
    const server = await listen((req, res) => {
      requests.push({ url: req.url ?? '', authorization: req.headers.authorization ?? '' });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.write('event: revision\ndata: {"revision":7}\n\n');
      streams.push(res);
    });
    const revisions: number[] = [];
    const statuses: SyncWatchStatus[] = [];
    const handle = watchSyncRevisions({
      serverUrl: `${server.url}/`,
      notebookId: 'live-nb',
      token: 'secret',
      retryMs: 20,
      maxRetryMs: 40,
      onRevision: (revision) => revisions.push(revision),
      onStatus: (status) => statuses.push(status),
    });
    try {
      await waitFor(() => revisions.includes(7), 'initial revision was not delivered');
      expect(requests[0]).toEqual({ url: '/v1/notebooks/live-nb/events', authorization: 'Bearer secret' });
      expect(statuses.some((status) => status.state === 'live')).toBe(true);

      streams[0].write(': keepalive\n\n');
      streams[0].write('event: revision\ndata: {"revision":8}\n\n');
      await waitFor(() => revisions.includes(8), 'later revision was not delivered');

      handle.stop();
      await waitFor(() => statuses.some((status) => status.state === 'stopped'), 'stopped status was not emitted');
      try {
        streams[0].write('event: revision\ndata: {"revision":9}\n\n');
      } catch {
        // the watcher may already have closed the socket
      }
      await delay(80);
      expect(revisions).toEqual([7, 8]);
    } finally {
      handle.stop();
      await server.close();
    }
  });

  it('reconnects after a closed stream and applies backoff status between attempts', async () => {
    let connections = 0;
    const server = await listen((_req, res) => {
      const index = connections;
      connections += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`event: revision\ndata: {"revision":${index + 1}}\n\n`);
      if (index === 0) {
        setTimeout(() => res.end(), 20);
      }
    });
    const revisions: number[] = [];
    const statuses: SyncWatchStatus[] = [];
    const handle = watchSyncRevisions({
      serverUrl: server.url,
      notebookId: 'retry-nb',
      retryMs: 20,
      maxRetryMs: 40,
      onRevision: (revision) => revisions.push(revision),
      onStatus: (status) => statuses.push(status),
    });
    try {
      await waitFor(() => connections >= 2 && revisions.includes(2), 'watcher did not reconnect and receive revision 2');
      expect(revisions[0]).toBe(1);
      const retry = statuses.find((status) => status.state === 'retrying');
      expect(retry?.retryInMs).toBe(20);
      expect(statuses.filter((status) => status.state === 'live').length).toBeGreaterThanOrEqual(2);
    } finally {
      handle.stop();
      await server.close();
    }
  });

  it('stops permanently on 401 and 403 without retrying, and rejects invalid targets', async () => {
    for (const status of [401, 403]) {
      let hits = 0;
      const server = await listen((_req, res) => {
        hits += 1;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
      });
      const statuses: SyncWatchStatus[] = [];
      const revisions: number[] = [];
      const handle = watchSyncRevisions({
        serverUrl: server.url,
        notebookId: 'denied-nb',
        token: 'nope',
        retryMs: 20,
        maxRetryMs: 20,
        onRevision: (revision) => revisions.push(revision),
        onStatus: (next) => statuses.push(next),
      });
      try {
        await waitFor(() => statuses.some((next) => next.state === 'error'), `HTTP ${status} did not stop the watcher`);
        await delay(100);
        expect(hits).toBe(1);
        expect(statuses.filter((next) => next.state === 'retrying')).toEqual([]);
        expect(revisions).toEqual([]);
        const stopped = statuses.find((next) => next.state === 'error');
        expect(stopped?.error).toContain(String(status));
      } finally {
        handle.stop();
        await server.close();
      }
    }

    expect(() => watchSyncRevisions({ serverUrl: 'ftp://example.com', notebookId: 'nb', onRevision: () => {} })).toThrow(
      /http/,
    );
    expect(() => watchSyncRevisions({ serverUrl: 'http://example.com/?q=1', notebookId: 'nb', onRevision: () => {} })).toThrow(
      /query or fragment/,
    );
    expect(() => watchSyncRevisions({ serverUrl: 'http://example.com', notebookId: 'bad id', onRevision: () => {} })).toThrow(
      /Notebook id/,
    );
  });

  it('stops retry timers when stopped during a pending reconnect', async () => {
    const server = await listen((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const statuses: SyncWatchStatus[] = [];
    const handle = watchSyncRevisions({
      serverUrl: server.url,
      notebookId: 'offline-nb',
      retryMs: 120,
      maxRetryMs: 240,
      onRevision: () => {},
      onStatus: (status) => statuses.push(status),
    });
    try {
      await waitFor(() => statuses.some((status) => status.state === 'retrying'), '503 did not schedule a retry');
      handle.stop();
      const countAtStop = statuses.length;
      await delay(300);
      expect(statuses.length).toBe(countAtStop);
    } finally {
      handle.stop();
      await server.close();
    }
  });
});

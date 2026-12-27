/**
 * Live revision notifications. The server sends Server-Sent Events whose only
 * payload is `{"revision":<n>}`. Snapshots still travel through the existing
 * encrypted GET/PUT endpoints; this module only wakes the normal sync flow.
 */

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Incremental Server-Sent Events parser. It ignores comments and unknown
 * fields, joins multi-line data with "\n", and tolerates chunks split inside a
 * CRLF line ending. Frames are dispatched on a blank line.
 */
export class SseParser {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];

  push(chunk: string): SseEvent[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const match = /\r\n|\n|\r/.exec(this.buffer);
      if (!match) break;
      const index = match.index;
      const terminator = match[0];
      // A trailing CR may be the first half of a CRLF split across chunks.
      if (terminator === '\r' && index === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + terminator.length);
      const event = this.pushLine(line);
      if (event) events.push(event);
    }
    return events;
  }

  private pushLine(line: string): SseEvent | null {
    if (line === '') {
      const event =
        this.dataLines.length > 0
          ? { event: this.eventName || 'message', data: this.dataLines.join('\n') }
          : null;
      this.eventName = '';
      this.dataLines = [];
      return event;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventName = value;
    else if (field === 'data') this.dataLines.push(value);
    return null;
  }
}

export interface SyncWatchTarget {
  serverUrl: string;
  notebookId: string;
  token?: string;
}

export type SyncWatchState = 'connecting' | 'live' | 'retrying' | 'error' | 'stopped';

export interface SyncWatchStatus {
  state: SyncWatchState;
  error?: string;
  retryInMs?: number;
}

export interface SyncWatchOptions extends SyncWatchTarget {
  onRevision: (revision: number) => void;
  onStatus?: (status: SyncWatchStatus) => void;
  /** First reconnect delay. Doubles on each failure up to maxRetryMs. */
  retryMs?: number;
  maxRetryMs?: number;
}

export interface SyncWatchHandle {
  stop: () => void;
}

const NOTEBOOK_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function normalizeTarget(target: SyncWatchTarget): SyncWatchTarget {
  let url: URL;
  try {
    url = new URL(String(target?.serverUrl ?? '').trim());
  } catch {
    throw new Error('Server URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Server URL must start with http:// or https://');
  }
  if (url.search || url.hash) throw new Error('Server URL must not include a query or fragment.');
  const notebookId = String(target?.notebookId ?? '').trim();
  if (!NOTEBOOK_ID.test(notebookId)) {
    throw new Error(
      'Notebook id must start with a letter or digit and use letters, digits, hyphens, or underscores (max 64).',
    );
  }
  const token = typeof target?.token === 'string' && target.token.trim() ? target.token.trim() : undefined;
  return { serverUrl: url.toString().replace(/\/+$/, ''), notebookId, token };
}

/**
 * Subscribe to `/v1/notebooks/:id/events` and call onRevision for each
 * revision event. Network failures reconnect with exponential backoff. HTTP
 * 401 and 403 stop the watcher permanently. stop() aborts the in-flight
 * stream and clears any reconnect timer.
 */
export function watchSyncRevisions(options: SyncWatchOptions): SyncWatchHandle {
  const target = normalizeTarget(options);
  const initialRetry = Math.max(10, Math.floor(options.retryMs ?? 1000));
  const maxRetry = Math.max(initialRetry, Math.floor(options.maxRetryMs ?? 30000));
  const eventsUrl = `${target.serverUrl}/v1/notebooks/${encodeURIComponent(target.notebookId)}/events`;
  let stopped = false;
  let retryDelay = initialRetry;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;

  const emitStatus = (status: SyncWatchStatus) => {
    if (!options.onStatus) return;
    try {
      options.onStatus(status);
    } catch {
      // A status listener must not take down the watcher.
    }
  };

  const scheduleRetry = (reason: string) => {
    if (stopped || retryTimer) return;
    const delay = retryDelay;
    retryDelay = Math.min(maxRetry, retryDelay * 2);
    emitStatus({ state: 'retrying', retryInMs: delay, error: reason });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
    retryTimer.unref?.();
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    const current = new AbortController();
    controller = current;
    emitStatus({ state: 'connecting' });
    let response: Response;
    try {
      response = await fetch(eventsUrl, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          ...(target.token ? { authorization: `Bearer ${target.token}` } : {}),
        },
        signal: current.signal,
      });
    } catch (error) {
      if (stopped || current.signal.aborted) return;
      scheduleRetry(error instanceof Error ? error.message : String(error));
      return;
    }
    if (stopped || current.signal.aborted) return;
    if (response.status === 401 || response.status === 403) {
      stopped = true;
      const reason =
        response.status === 401
          ? 'Sync server rejected the token (HTTP 401).'
          : 'Sync server refused live updates for this notebook (HTTP 403).';
      emitStatus({ state: 'error', error: reason });
      return;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (response.status !== 200 || !response.body || !contentType.startsWith('text/event-stream')) {
      scheduleRetry(`Live updates request failed (HTTP ${response.status}).`);
      try {
        await response.body?.cancel();
      } catch {
        // ignore a stream that already ended
      }
      return;
    }
    retryDelay = initialRetry;
    emitStatus({ state: 'live' });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          if (event.event !== 'revision') continue;
          let payload: unknown;
          try {
            payload = JSON.parse(event.data);
          } catch {
            continue;
          }
          const revision =
            payload !== null && typeof payload === 'object'
              ? Number((payload as { revision?: unknown }).revision)
              : Number.NaN;
          if (Number.isInteger(revision) && revision >= 0) options.onRevision(revision);
        }
      }
    } catch {
      if (stopped || current.signal.aborted) return;
    }
    if (stopped) return;
    try {
      await reader.cancel();
    } catch {
      // ignore cancellation errors after a closed stream
    }
    scheduleRetry('Live connection closed.');
  };

  void connect();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      controller?.abort();
      emitStatus({ state: 'stopped' });
    },
  };
}

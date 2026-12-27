#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createSyncServer, type SyncServerOptions } from './server.js';

function usage(): string {
  return [
    'Usage: endpaper-sync [--port 8787] [--host 127.0.0.1] [--data ./endpaper-sync.sqlite]',
    '                     [--token <token>] [--tokens <tokens.json>] [--cert <cert.pem> --key <key.pem>]',
    '                     [--accounts]',
    '',
    'Environment: ENDPAPER_SYNC_TOKEN sets the optional bearer token.',
    'Tokens file format: {"token": "*"} or {"token": ["notebook-id", ...]}',
    'Accounts: --accounts enables users, sessions, invitations, per-notebook roles, share links, and the UI at /ui.',
  ].join('\n');
}

interface Options {
  port: number;
  host: string;
  data: string;
  token?: string;
  tokensFile?: string;
  cert?: string;
  key?: string;
  accounts: boolean;
}

function parseArgs(argv: string[]): Options | null {
  const options: Options = {
    port: 8787,
    host: '127.0.0.1',
    data: './endpaper-sync.sqlite',
    token: process.env.ENDPAPER_SYNC_TOKEN,
    accounts: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return null;
    const take = (): string => {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      i++;
      return value;
    };
    if (arg === '--port') {
      const port = Number(take());
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be 0 to 65535');
      options.port = port;
    } else if (arg === '--host') options.host = take();
    else if (arg === '--data') options.data = take();
    else if (arg === '--token') options.token = take();
    else if (arg === '--tokens') options.tokensFile = take();
    else if (arg === '--cert') options.cert = take();
    else if (arg === '--key') options.key = take();
    else if (arg === '--accounts') options.accounts = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function loadTokens(file: string): Record<string, '*' | string[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read tokens file "${file}": ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Tokens file must be a JSON object that maps each token to "*" or a notebook id array');
  }
  const out: Record<string, '*' | string[]> = {};
  for (const [token, scope] of Object.entries(raw as Record<string, unknown>)) {
    if (!token.trim()) throw new Error('Tokens file contains an empty token');
    if (scope === '*') out[token] = '*';
    else if (Array.isArray(scope) && scope.every((id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id))) {
      out[token] = scope as string[];
    } else {
      throw new Error(`Token "${token}" must map to "*" or an array of notebook ids`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  let options: Options | null;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  if (!options) {
    console.log(usage());
    return;
  }
  if (Boolean(options.cert) !== Boolean(options.key)) {
    console.error('--cert and --key must be provided together.');
    process.exitCode = 1;
    return;
  }
  let serverOptions: SyncServerOptions;
  try {
    serverOptions = {
      dataFile: options.data,
      host: options.host,
      port: options.port,
      token: options.token,
      accounts: options.accounts,
      ...(options.tokensFile ? { tokens: loadTokens(options.tokensFile) } : {}),
      ...(options.cert && options.key
        ? { tls: { cert: readFileSync(options.cert), key: readFileSync(options.key) } }
        : {}),
    };
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const handle = await createSyncServer(serverOptions);
  console.log(`Endpaper sync server listening on ${handle.url}`);
  console.log(`Data file: ${handle.dataFile}`);
  if (serverOptions.tls) console.log('TLS enabled.');
  if (serverOptions.token) console.log('Global bearer token enabled for /v1 endpoints.');
  if (serverOptions.tokens) console.log(`Scoped tokens loaded: ${Object.keys(serverOptions.tokens).length}.`);
  if (serverOptions.accounts) console.log(`Accounts enabled. Open ${handle.url}/ui to manage users, notebooks, roles, and share links.`);
  const shutdown = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();

#!/usr/bin/env node
import { createSyncServer } from './server.js';

function usage(): string {
  return [
    'Usage: endpaper-sync [--port 8787] [--host 127.0.0.1] [--data ./endpaper-sync.sqlite] [--token <token>]',
    '',
    'Environment: ENDPAPER_SYNC_TOKEN sets the optional bearer token.',
  ].join('\n');
}

interface Options {
  port: number;
  host: string;
  data: string;
  token?: string;
}

function parseArgs(argv: string[]): Options | null {
  const options: Options = {
    port: 8787,
    host: '127.0.0.1',
    data: './endpaper-sync.sqlite',
    token: process.env.ENDPAPER_SYNC_TOKEN,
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
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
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
  const handle = await createSyncServer({
    dataFile: options.data,
    host: options.host,
    port: options.port,
    token: options.token,
  });
  console.log(`Endpaper sync server listening on ${handle.url}`);
  console.log(`Data file: ${handle.dataFile}`);
  if (options.token) console.log('Bearer token required for /v1 endpoints.');
  const shutdown = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();

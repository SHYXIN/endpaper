#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Notebook } from '@endpaper/core';
import { createEndpaperServer } from './server.js';

interface CliOptions {
  notebook: string;
  connection: string;
}

function usage(): string {
  return [
    'Usage: endpaper-mcp --notebook <path-to-sqlite> --connection <connection-name>',
    '',
    'Environment fallbacks: ENDPAPER_NOTEBOOK, ENDPAPER_CONNECTION',
  ].join('\n');
}

function parseArgs(argv: string[]): CliOptions | null {
  let notebook = process.env.ENDPAPER_NOTEBOOK ?? '';
  let connection = process.env.ENDPAPER_CONNECTION ?? '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return null;
    if (arg === '--notebook' || arg === '--connection') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--notebook') notebook = value;
      else connection = value;
      i++;
      continue;
    }
    if (arg.startsWith('--notebook=')) {
      notebook = arg.slice('--notebook='.length);
      continue;
    }
    if (arg.startsWith('--connection=')) {
      connection = arg.slice('--connection='.length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!notebook) throw new Error('Missing --notebook <path-to-sqlite>');
  if (!connection) throw new Error('Missing --connection <connection-name>');
  return { notebook, connection };
}

async function main(): Promise<void> {
  let options: CliOptions | null;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  if (!options) {
    console.error(usage());
    return;
  }
  let notebook: Notebook;
  try {
    notebook = Notebook.open(options.notebook);
  } catch (error) {
    console.error(`Failed to open notebook: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  try {
    const server = createEndpaperServer(notebook, options.connection);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    const shutdown = () => {
      try {
        notebook.close();
      } catch {
        // ignore
      }
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    try {
      notebook.close();
    } catch {
      // ignore
    }
    process.exitCode = 1;
  }
}

void main();

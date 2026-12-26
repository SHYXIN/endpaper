import path from 'node:path';
import { Notebook } from '@endpaper/core';
import { serveStdio } from '@endpaper/mcp';

function readFlag(args: string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === flag) return args[index + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const notebookPath = readFlag(args, '--notebook');
  const connection = readFlag(args, '--connection');
  if (!notebookPath || !connection) {
    throw new Error('Usage: endpaper-mcp --notebook <database> --connection <connection-name>');
  }
  const notebook = Notebook.open(path.resolve(notebookPath));
  await serveStdio(notebook, connection);
  const shutdown = () => {
    try {
      notebook.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

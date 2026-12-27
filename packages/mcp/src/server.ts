import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { normalizeTagName, type Notebook } from '@endpaper/core';

export async function serveStdio(notebook: Notebook, connectionName: string, token?: string): Promise<void> {
  const server = createEndpaperServer(notebook, connectionName, token);
  await server.connect(new StdioServerTransport());
}

const TOOLS: Tool[] = [
  {
    name: 'list_tags',
    description: 'List the tags defined in the notebook, including their typed fields and entity counts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'search_entities',
    description: 'Search tagged entities by tag and/or text in their name or field values. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Tag name without #, e.g. book' },
        query: { type: 'string', description: 'Case-insensitive text to match in name or field values' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_entity',
    description: 'Get one entity by id, including all of its typed fields. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_entity',
    description:
      'Create a new tagged block/entity. Writes are attributed to the connection and may wait for approval depending on its policy.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Tag name without #, e.g. task' },
        text: { type: 'string', description: 'Block text / entity name' },
        fields: {
          type: 'object',
          description: 'Typed field values; omitted fields get the tag defaults',
          additionalProperties: true,
        },
      },
      required: ['tag', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_entity_fields',
    description:
      'Update typed field values of an entity. Writes are attributed to the connection, logged in History and may wait for approval.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Entity id' },
        fields: {
          type: 'object',
          description: 'Fields to change, e.g. {"status":"Finished"}',
          additionalProperties: true,
        },
      },
      required: ['id', 'fields'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_recent_changes',
    description: 'Read the append-only op log, newest first. Use it to see pending or applied changes. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        status: { type: 'string', enum: ['applied', 'pending', 'rejected', 'reverted'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_pages',
    description: 'List every page in the notebook with its title, position and parent page id. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_page',
    description:
      'Read one page and its content blocks in document-tree order, with parent ids, positions, kinds, text and tags. The page row is not a block. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { pageId: { type: 'string', description: 'Page id, for example page-today' } },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_tag_schema',
    description: 'Read one tag definition and its typed fields, including relation, formula and rollup settings. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { tag: { type: 'string', description: 'Tag name without #, e.g. book' } },
      required: ['tag'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_tag_schema',
    description:
      'Replace the complete field list of an existing tag to add, remove or change fields. This never renames or deletes a tag. Writes are attributed to the connection, logged in History and follow its policy: approval queues the schema change and leaves the tag and entities unchanged until approved.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Existing tag name without #' },
        fields: {
          type: 'array',
          description:
            'The complete field list for the tag. Each item has key, label and type, plus type-specific fields such as options, default, targetTag, formula or rollup.',
          items: { type: 'object', additionalProperties: true },
        },
      },
      required: ['tag', 'fields'],
      additionalProperties: false,
    },
  },
];

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Argument "${key}" must be a non-empty string`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`Argument "${key}" must be a string`);
  return value;
}

function optionalLimit(args: Record<string, unknown>, fallback: number, max = 100): number {
  const value = args.limit;
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) throw new Error('Argument "limit" must be a positive integer');
  return Math.min(Math.floor(n), max);
}

export function createEndpaperServer(notebook: Notebook, connectionName: string, token?: string): Server {
  const connection = notebook.getConnection(connectionName);
  if (!connection) {
    throw new Error(
      `Connection "${connectionName}" is not registered in this notebook. Add it in Endpaper under Connections first.`,
    );
  }
  const server = new Server(
    { name: 'endpaper', version: '0.2.0-alpha.1' },
    { capabilities: { tools: {} } },
  );
  const boundName = connection.name;
  const suppliedToken = typeof token === 'string' ? token : undefined;

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: rawArgs } = request.params;
    const args = asRecord(rawArgs);
    try {
      // Read the connection and its token hash from SQLite on every call so a
      // policy change, token rotation or revoke in another process applies now.
      const current = notebook.getConnection(boundName);
      if (!current) {
        throw new Error(`Connection "${boundName}" is no longer registered in this notebook.`);
      }
      // A tokenized connection needs its matching token. A connection with no
      // stored token accepts no-token calls only; a supplied stale token never works.
      const supplied = suppliedToken ?? '';
      const authorized = current.hasToken
        ? notebook.verifyConnectionToken(boundName, supplied)
        : supplied.length === 0;
      if (!authorized) {
        throw new Error(
          'Unauthorized: this connection needs its matching token, or needs no token when none is set. Pass it with --token or set ENDPAPER_CONNECTION_TOKEN. Tokens are generated per connection in Endpaper under Connections and are local to this device.',
        );
      }
      let payload: unknown;
      switch (name) {
        case 'list_tags': {
          const tags = notebook.listTags().map((tag) => ({
            ...tag,
            count: notebook.listEntities({ tag: tag.name, limit: 100000 }).length,
          }));
          payload = { connection: current, tags };
          break;
        }
        case 'search_entities': {
          const entities = notebook.listEntities({
            tag: optionalString(args, 'tag'),
            query: optionalString(args, 'query'),
            limit: optionalLimit(args, 20),
          });
          payload = { connection: current.name, count: entities.length, entities };
          break;
        }
        case 'get_entity': {
          const id = requiredString(args, 'id');
          const entity = notebook.getEntity(id);
          if (!entity) throw new Error(`Entity not found: ${id}`);
          payload = { entity };
          break;
        }
        case 'create_entity': {
          const tag = requiredString(args, 'tag');
          const text = requiredString(args, 'text');
          const fields = args.fields === undefined ? {} : asRecord(args.fields);
          if (args.fields !== undefined && (args.fields === null || typeof args.fields !== 'object' || Array.isArray(args.fields))) {
            throw new Error('Argument "fields" must be an object');
          }
          const result = notebook.agentCreateEntity(current.name, { tag, text, fields });
          payload = {
            status: result.status,
            opIds: result.opIds,
            entity: result.entity,
            message:
              result.status === 'pending'
                ? `Queued for approval as change #${result.opIds.join(', #')}. Approve or reject it in Endpaper History.`
                : `Created #${tag} "${text}".`,
          };
          break;
        }
        case 'update_entity_fields': {
          const id = requiredString(args, 'id');
          if (args.fields === null || typeof args.fields !== 'object' || Array.isArray(args.fields)) {
            throw new Error('Argument "fields" must be an object');
          }
          const result = notebook.agentUpdateFields(current.name, id, args.fields as Record<string, unknown>);
          payload = {
            status: result.status,
            opIds: result.opIds,
            entity: result.entity,
            message:
              result.status === 'pending'
                ? `Queued for approval as change #${result.opIds.join(', #')}. Approve or reject it in Endpaper History.`
                : result.opIds.length === 0
                  ? 'No field values changed.'
                  : 'Fields updated.',
          };
          break;
        }
        case 'get_recent_changes': {
          const limit = optionalLimit(args, 20);
          const status = optionalString(args, 'status');
          if (status && !['applied', 'pending', 'rejected', 'reverted'].includes(status)) {
            throw new Error('Argument "status" must be one of applied, pending, rejected, reverted');
          }
          let changes = notebook.listOps(500);
          if (status) changes = changes.filter((op) => op.status === status);
          payload = { connection: current.name, changes: changes.slice(0, limit) };
          break;
        }
        case 'list_pages': {
          payload = { connection: current, pages: notebook.listPages() };
          break;
        }
        case 'get_page': {
          const pageId = requiredString(args, 'pageId');
          const content = notebook.getPageContent(pageId);
          payload = { connection: current, page: content.page, blocks: content.blocks };
          break;
        }
        case 'get_tag_schema': {
          const normalized = normalizeTagName(requiredString(args, 'tag'));
          const schema = notebook.getTag(normalized);
          if (!schema) throw new Error(`Tag not found: #${normalized}`);
          payload = { connection: current, schema };
          break;
        }
        case 'update_tag_schema': {
          const tag = requiredString(args, 'tag');
          if (!Array.isArray(args.fields)) {
            throw new Error('Argument "fields" must be an array of field definitions');
          }
          const result = notebook.agentUpdateTagSchema(current.name, tag, args.fields);
          payload = {
            connection: current,
            status: result.status,
            opIds: result.opIds,
            schema: result.schema,
            ...(result.pendingSchema ? { pendingSchema: result.pendingSchema } : {}),
            message:
              result.opIds.length === 0
                ? 'No schema changes.'
                : result.status === 'pending'
                  ? `Queued for approval as change #${result.opIds.join(', #')}. Approve or reject it in Endpaper History.`
                  : `Updated the fields of #${result.schema.name}.`,
          };
          break;
        }
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      };
    }
  });

  return server;
}

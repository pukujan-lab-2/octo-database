/**
 * Octo CLI — composable, zero-dependency command-line client for OctoDB.
 *
 * Talks exclusively to Octo's authenticated HTTP API using `OCTO_URL` and
 * `OCTO_API_KEY` (or `--url` / `--key`). Automatically infers the workspace ID
 * from `/api/me` when authenticated with a workspace-scoped key (`octo_live_ws_`).
 *
 * Supports `--json` for scriptable, low-token agent workflows alongside readable
 * terminal summaries.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  buildPhoenixPromptVersionData,
  type PhoenixModelProvider,
  type PhoenixPromptMessage,
  type PhoenixTemplateFormat,
} from '../lib/phoenix-prompts';

export interface OctoCliDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  readFile?: (filePath: string) => Promise<Buffer>;
  writeFile?: (filePath: string, data: Buffer) => Promise<void>;
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'url',
  'key',
  'ws',
  'workspace',
  'limit',
  'collection',
  'space',
  'title',
  'text',
  'file',
  'out',
  'o',
  'variant',
  'params',
  'ns',
  'namespace',
  'lang',
  'language',
  'system',
  'user',
  'messages-file',
  'model',
  'provider',
  'format',
  'description',
  'prompt-description',
  'tag',
  'version',
  'name',
  'body',
  'mime',
]);

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
          flags[key] = argv[++i]!;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (arg === '-h') {
      flags['help'] = true;
      continue;
    }
    if (arg === '-o' && i + 1 < argv.length) {
      flags['out'] = argv[++i]!;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function flagString(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function flagBool(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  for (const name of names) {
    const val = flags[name];
    if (val === true || val === 'true' || val === '1') return true;
  }
  return false;
}

const ROOT_HELP = `Octo CLI — command-line client for OctoDB workspaces, files, search, SQL, graph, prompts & traces

Usage:
  octo <command> [subcommand] [args...] [options]

Global options:
  --url <url>           Octo base URL (or env OCTO_URL)
  --key <token>         Octo API key / bearer token (or env OCTO_API_KEY)
  --ws <workspaceId>    Workspace UUID (or env OCTO_WORKSPACE_ID; auto-inferred for workspace-scoped keys)
  --json                Emit compact machine-readable JSON
  -h, --help            Show help for the CLI or a command group

Commands:
  health                Check Octo server and engine health (Postgres, Qdrant, R2, Analytics)
  whoami                Show authenticated principal, key scopes, and bound workspace
  workspaces            list | get [ws] | brief [ws]
  files                 list | upload <path> [--mime M] | download <fileId> [-o out] [--variant V] | delete <fileId>
  rag                   query <text> [--collection C] [--space text|multimodal|audio|both] [--limit N] [--media]
                        ingest --title <t> (--text <s> | --file <path>) [--collection C]
                        docs [--collection C] | delete <docId>
  sql <statement>       Run SQL against the workspace's provisioned Postgres database [--params JSON]
  graph                 query <expr> [--ns default] [--lang opencypher|sql|gremlin] | namespaces | schema [--ns default] | health
  prompts               list [--name N] | create <name> (--system S | --user U | --messages-file F) [--model M] [--provider P] [--tag T]
                        get <name> [--tag T | --version ID] | versions <name> | tag <versionId> <tag> | delete <name>
  traces                read [spans|traces|sessions|span_annotations|...] [--limit N] | link
  ops                   summary | events | retry <jobId>
  api <METHOD> <path>   Authenticated escape hatch to any Octo HTTP route [--body JSON]
`;

class CliUsageError extends Error {
  readonly exitCode = 2;
}

class CliApiError extends Error {
  readonly status: number;
  readonly payload: unknown;
  constructor(status: number, message: string, payload: unknown) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

export async function runOctoCli(argv: string[], deps: OctoCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s));
  const readFile = deps.readFile ?? ((p: string) => fs.readFile(p));
  const writeFile = deps.writeFile ?? ((p: string, data: Buffer) => fs.writeFile(p, data));

  const parsed = parseCliArgs(argv);
  const { positionals, flags } = parsed;
  const cmd = positionals[0];
  const jsonMode = flagBool(flags, 'json');

  if (!cmd || cmd === 'help' || (flagBool(flags, 'help') && positionals.length === 0)) {
    stdout(ROOT_HELP);
    return 0;
  }
  if (flagBool(flags, 'help')) {
    stdout(ROOT_HELP);
    return 0;
  }

  const rawUrl = flagString(flags, 'url') ?? env['OCTO_URL'] ?? env['OCTO_BASE_URL'];
  const baseUrl = rawUrl?.replace(/\/+$/, '');
  const apiKey = flagString(flags, 'key') ?? env['OCTO_API_KEY'] ?? env['OCTO_TOKEN'];
  let cachedWorkspaceId = flagString(flags, 'ws', 'workspace') ?? env['OCTO_WORKSPACE_ID'];

  function requireBaseUrl(): string {
    if (!baseUrl) {
      throw new CliUsageError('Missing Octo URL. Set OCTO_URL or pass --url https://<your-octo-host>');
    }
    return baseUrl;
  }

  function requireAuthHeaders(): Record<string, string> {
    if (!apiKey) {
      throw new CliUsageError('Missing Octo API key. Set OCTO_API_KEY or pass --key octo_live_...');
    }
    return { authorization: `Bearer ${apiKey}` };
  }

  async function requestJson(
    method: string,
    urlPath: string,
    body?: unknown,
    opts: { auth?: boolean } = {}
  ): Promise<unknown> {
    const url = `${requireBaseUrl()}${urlPath.startsWith('/') ? urlPath : `/${urlPath}`}`;
    const headers: Record<string, string> = opts.auth === false ? {} : requireAuthHeaders();
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let payload: unknown = null;
    if (text.length > 0) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (!res.ok) {
      const msg =
        typeof payload === 'object' && payload !== null && 'error' in payload
          ? String((payload as Record<string, unknown>)['error'])
          : `HTTP ${res.status}`;
      throw new CliApiError(res.status, msg, payload);
    }
    return payload;
  }

  async function resolveWorkspaceId(explicit?: string): Promise<string> {
    const candidate = explicit ?? cachedWorkspaceId;
    if (candidate) return candidate;
    const me = (await requestJson('GET', '/api/me')) as { apiKey?: { workspaceId?: string | null } };
    const inferred = me?.apiKey?.workspaceId ?? undefined;
    if (inferred) {
      cachedWorkspaceId = inferred;
      return inferred;
    }
    throw new CliUsageError(
      'Missing workspace ID. Set OCTO_WORKSPACE_ID, pass --ws <workspaceId>, or use a workspace-scoped key.'
    );
  }

  function print(value: unknown): void {
    stdout(jsonMode ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`);
  }

  try {
    switch (cmd) {
      case 'health': {
        const res = await requestJson('GET', '/health', undefined, { auth: false });
        print(res);
        return 0;
      }

      case 'whoami': {
        const res = await requestJson('GET', '/api/me');
        print(res);
        return 0;
      }

      case 'workspaces': {
        const sub = positionals[1] ?? 'list';
        if (sub === 'list') {
          print(await requestJson('GET', '/api/workspaces'));
          return 0;
        }
        if (sub === 'get') {
          const ws = await resolveWorkspaceId(positionals[2]);
          print(await requestJson('GET', `/api/workspaces/${encodeURIComponent(ws)}`));
          return 0;
        }
        if (sub === 'brief') {
          const ws = await resolveWorkspaceId(positionals[2]);
          print(await requestJson('GET', `/api/workspaces/${encodeURIComponent(ws)}/brief`));
          return 0;
        }
        throw new CliUsageError(`Unknown workspaces subcommand "${sub}". Use: list | get | brief`);
      }

      case 'files': {
        const sub = positionals[1] ?? 'list';
        const ws = await resolveWorkspaceId();
        if (sub === 'list') {
          print(await requestJson('GET', `/api/files?workspaceId=${encodeURIComponent(ws)}`));
          return 0;
        }
        if (sub === 'upload') {
          const filePath = positionals[2];
          if (!filePath) throw new CliUsageError('Usage: octo files upload <path> [--mime <mimeType>]');
          const bytes = await readFile(filePath);
          const filename = path.basename(filePath);
          const mimeType = flagString(flags, 'mime') ?? 'application/octet-stream';
          const url = `${requireBaseUrl()}/api/files/upload?workspaceId=${encodeURIComponent(ws)}&filename=${encodeURIComponent(filename)}`;
          const res = await fetchImpl(url, {
            method: 'POST',
            headers: { ...requireAuthHeaders(), 'content-type': mimeType },
            body: new Uint8Array(bytes),
          });
          const text = await res.text();
          let payload: unknown = text;
          try {
            payload = JSON.parse(text);
          } catch {
            // keep text
          }
          if (!res.ok) throw new CliApiError(res.status, `Upload failed (HTTP ${res.status})`, payload);
          print(payload);
          return 0;
        }
        if (sub === 'download') {
          const fileId = positionals[2];
          if (!fileId) throw new CliUsageError('Usage: octo files download <fileId> [-o <outPath>] [--variant <v>]');
          const variant = flagString(flags, 'variant');
          const qs = new URLSearchParams({ workspaceId: ws, fileId });
          if (variant) qs.set('variant', variant);
          const url = `${requireBaseUrl()}/api/files/content?${qs.toString()}`;
          const res = await fetchImpl(url, { method: 'GET', headers: requireAuthHeaders() });
          if (!res.ok) {
            throw new CliApiError(res.status, `Download failed (HTTP ${res.status})`, await res.text());
          }
          const buf = Buffer.from(await res.arrayBuffer());
          const outPath = flagString(flags, 'out', 'o');
          if (outPath) {
            await writeFile(outPath, buf);
            print({ saved: outPath, bytes: buf.byteLength, fileId, ...(variant ? { variant } : {}) });
          } else {
            stdout(buf.toString('utf8'));
          }
          return 0;
        }
        if (sub === 'delete') {
          const fileId = positionals[2];
          if (!fileId) throw new CliUsageError('Usage: octo files delete <fileId>');
          print(
            await requestJson(
              'DELETE',
              `/api/files/${encodeURIComponent(fileId)}?workspaceId=${encodeURIComponent(ws)}`
            )
          );
          return 0;
        }
        throw new CliUsageError(`Unknown files subcommand "${sub}". Use: list | upload | download | delete`);
      }

      case 'rag': {
        const sub = positionals[1];
        const ws = await resolveWorkspaceId();
        if (sub === 'query') {
          const queryText = positionals.slice(2).join(' ').trim();
          if (!queryText) throw new CliUsageError('Usage: octo rag query "<question>" [--collection C] [--space text|multimodal|audio|both]');
          const collection = flagString(flags, 'collection');
          const space = flagString(flags, 'space');
          const limitRaw = flagString(flags, 'limit');
          const includeMediaUrls = flagBool(flags, 'media');
          const body: Record<string, unknown> = {
            workspaceId: ws,
            query: queryText,
            ...(limitRaw ? { limit: Number(limitRaw) } : {}),
            ...(space ? { space } : {}),
            ...(includeMediaUrls ? { includeMediaUrls: true } : {}),
            ...(collection ? { filter: { collection } } : {}),
          };
          print(await requestJson('POST', '/api/rag/query', body));
          return 0;
        }
        if (sub === 'ingest') {
          const title = flagString(flags, 'title');
          const textFlag = flagString(flags, 'text');
          const fileFlag = flagString(flags, 'file');
          const collection = flagString(flags, 'collection');
          if (!title) throw new CliUsageError('Usage: octo rag ingest --title <title> (--text <text> | --file <path>)');
          let text = textFlag;
          if (!text && fileFlag) {
            text = (await readFile(fileFlag)).toString('utf8');
          }
          if (!text) throw new CliUsageError('Provide --text <text> or --file <path> to ingest');
          print(
            await requestJson('POST', '/api/rag/ingest', {
              workspaceId: ws,
              title,
              text,
              ...(collection ? { collection } : {}),
            })
          );
          return 0;
        }
        if (sub === 'docs') {
          const collection = flagString(flags, 'collection');
          const qs = new URLSearchParams({ workspaceId: ws });
          if (collection) qs.set('collection', collection);
          print(await requestJson('GET', `/api/rag/documents?${qs.toString()}`));
          return 0;
        }
        if (sub === 'delete') {
          const docId = positionals[2];
          if (!docId) throw new CliUsageError('Usage: octo rag delete <documentId>');
          print(
            await requestJson(
              'DELETE',
              `/api/rag/documents/${encodeURIComponent(docId)}?workspaceId=${encodeURIComponent(ws)}`
            )
          );
          return 0;
        }
        throw new CliUsageError(`Unknown rag subcommand "${sub ?? ''}". Use: query | ingest | docs | delete`);
      }

      case 'sql': {
        const ws = await resolveWorkspaceId();
        const sql = positionals.slice(1).join(' ').trim();
        if (!sql) throw new CliUsageError('Usage: octo sql "<SQL statement>" [--params "[...]"]');
        const paramsRaw = flagString(flags, 'params');
        let params: unknown[] | undefined;
        if (paramsRaw) {
          try {
            const parsedParams = JSON.parse(paramsRaw);
            if (!Array.isArray(parsedParams)) throw new Error('not array');
            params = parsedParams;
          } catch {
            throw new CliUsageError('--params must be a valid JSON array');
          }
        }
        print(
          await requestJson('POST', `/api/workspaces/${encodeURIComponent(ws)}/query`, {
            sql,
            ...(params ? { params } : {}),
          })
        );
        return 0;
      }

      case 'graph': {
        const sub = positionals[1];
        const ws = await resolveWorkspaceId();
        if (sub === 'query') {
          const expr = positionals.slice(2).join(' ').trim();
          if (!expr) throw new CliUsageError('Usage: octo graph query "<OpenCypher/SQL/Gremlin>" [--ns default] [--lang opencypher]');
          const namespace = flagString(flags, 'ns', 'namespace');
          const language = flagString(flags, 'lang', 'language') ?? 'opencypher';
          print(
            await requestJson('POST', '/api/graph/query', {
              workspaceId: ws,
              query: expr,
              language,
              ...(namespace ? { namespace } : {}),
            })
          );
          return 0;
        }
        if (sub === 'namespaces') {
          print(await requestJson('GET', `/api/graph/namespaces?workspaceId=${encodeURIComponent(ws)}`));
          return 0;
        }
        if (sub === 'schema') {
          const namespace = flagString(flags, 'ns', 'namespace') ?? 'default';
          print(
            await requestJson(
              'GET',
              `/api/graph/schema?workspaceId=${encodeURIComponent(ws)}&namespace=${encodeURIComponent(namespace)}`
            )
          );
          return 0;
        }
        if (sub === 'health') {
          print(await requestJson('GET', `/api/graph/health?workspaceId=${encodeURIComponent(ws)}`));
          return 0;
        }
        throw new CliUsageError(`Unknown graph subcommand "${sub ?? ''}". Use: query | namespaces | schema | health`);
      }

      case 'prompts': {
        const sub = positionals[1] ?? 'list';
        const ws = await resolveWorkspaceId();
        const otelBase = `/api/workspaces/${encodeURIComponent(ws)}/otel/v1`;

        if (sub === 'list') {
          const name = flagString(flags, 'name');
          const limit = flagString(flags, 'limit');
          const qs = new URLSearchParams();
          if (name) qs.set('name', name);
          if (limit) qs.set('limit', limit);
          const q = qs.toString();
          print(await requestJson('GET', `${otelBase}/prompts${q ? `?${q}` : ''}`));
          return 0;
        }
        if (sub === 'create') {
          const name = positionals[2] ?? flagString(flags, 'name');
          if (!name) {
            throw new CliUsageError(
              'Usage: octo prompts create <name> (--system "..." | --user "..." | --messages-file path.json) [--model gpt-4o-mini] [--provider OPENAI] [--tag production]'
            );
          }
          let messages: PhoenixPromptMessage[] | undefined;
          const messagesFile = flagString(flags, 'messages-file');
          if (messagesFile) {
            const parsedMsgs = JSON.parse((await readFile(messagesFile)).toString('utf8'));
            if (!Array.isArray(parsedMsgs)) throw new CliUsageError('--messages-file must contain a JSON array of {role, content}');
            messages = parsedMsgs as PhoenixPromptMessage[];
          }
          const version = buildPhoenixPromptVersionData({
            messages,
            system: flagString(flags, 'system'),
            user: flagString(flags, 'user'),
            modelProvider: flagString(flags, 'provider') as PhoenixModelProvider | undefined,
            modelName: flagString(flags, 'model'),
            templateFormat: flagString(flags, 'format') as PhoenixTemplateFormat | undefined,
            description: flagString(flags, 'description'),
          });
          const promptDescription = flagString(flags, 'prompt-description');
          const created = (await requestJson('POST', `${otelBase}/prompts`, {
            prompt: {
              name,
              ...(promptDescription !== undefined ? { description: promptDescription } : {}),
            },
            version,
          })) as { data?: { id?: string } };
          const tag = flagString(flags, 'tag');
          if (tag && created?.data?.id) {
            await requestJson('POST', `${otelBase}/prompt_versions/${encodeURIComponent(created.data.id)}/tags`, {
              name: tag,
            });
            print({ ...created, appliedTag: tag });
            return 0;
          }
          print(created);
          return 0;
        }
        if (sub === 'get') {
          const versionId = flagString(flags, 'version');
          if (versionId) {
            print(await requestJson('GET', `${otelBase}/prompt_versions/${encodeURIComponent(versionId)}`));
            return 0;
          }
          const name = positionals[2] ?? flagString(flags, 'name');
          if (!name) throw new CliUsageError('Usage: octo prompts get <name> [--tag production | --version <versionId>]');
          const tag = flagString(flags, 'tag');
          const target = tag
            ? `${otelBase}/prompts/${encodeURIComponent(name)}/tags/${encodeURIComponent(tag)}`
            : `${otelBase}/prompts/${encodeURIComponent(name)}/latest`;
          print(await requestJson('GET', target));
          return 0;
        }
        if (sub === 'versions') {
          const name = positionals[2] ?? flagString(flags, 'name');
          if (!name) throw new CliUsageError('Usage: octo prompts versions <name> [--limit N]');
          const limit = flagString(flags, 'limit');
          const qs = limit ? `?limit=${encodeURIComponent(limit)}` : '';
          print(await requestJson('GET', `${otelBase}/prompts/${encodeURIComponent(name)}/versions${qs}`));
          return 0;
        }
        if (sub === 'tag') {
          const versionId = positionals[2];
          const tag = positionals[3] ?? flagString(flags, 'tag');
          if (!versionId || !tag) throw new CliUsageError('Usage: octo prompts tag <versionId> <tag> [--description "..."]');
          const description = flagString(flags, 'description');
          const res = await requestJson('POST', `${otelBase}/prompt_versions/${encodeURIComponent(versionId)}/tags`, {
            name: tag,
            ...(description !== undefined ? { description } : {}),
          });
          print(res ?? { tagged: true, versionId, tag });
          return 0;
        }
        if (sub === 'delete') {
          const name = positionals[2] ?? flagString(flags, 'name');
          if (!name) throw new CliUsageError('Usage: octo prompts delete <name>');
          const res = await requestJson('DELETE', `${otelBase}/prompts/${encodeURIComponent(name)}`);
          print(res ?? { deleted: true, name });
          return 0;
        }
        throw new CliUsageError(`Unknown prompts subcommand "${sub}". Use: list | create | get | versions | tag | delete`);
      }

      case 'traces': {
        const sub = positionals[1] ?? 'read';
        const ws = await resolveWorkspaceId();
        if (sub === 'read') {
          const resource = positionals[2] ?? 'spans';
          const limit = flagString(flags, 'limit');
          const qs = limit ? `?limit=${encodeURIComponent(limit)}` : '';
          print(
            await requestJson(
              'GET',
              `/api/workspaces/${encodeURIComponent(ws)}/otel/read/${encodeURIComponent(resource)}${qs}`
            )
          );
          return 0;
        }
        if (sub === 'link') {
          print(await requestJson('GET', `/api/workspaces/${encodeURIComponent(ws)}/otel/link`));
          return 0;
        }
        throw new CliUsageError(`Unknown traces subcommand "${sub}". Use: read | link`);
      }

      case 'ops': {
        const sub = positionals[1] ?? 'summary';
        const ws = await resolveWorkspaceId();
        if (sub === 'summary') {
          print(await requestJson('GET', `/api/ops/summary?workspaceId=${encodeURIComponent(ws)}`));
          return 0;
        }
        if (sub === 'events') {
          print(await requestJson('GET', `/api/ops/events?workspaceId=${encodeURIComponent(ws)}`));
          return 0;
        }
        if (sub === 'retry') {
          const jobId = positionals[2];
          if (!jobId) throw new CliUsageError('Usage: octo ops retry <jobId>');
          print(await requestJson('POST', `/api/jobs/${encodeURIComponent(jobId)}/retry`, { workspaceId: ws }));
          return 0;
        }
        throw new CliUsageError(`Unknown ops subcommand "${sub}". Use: summary | events | retry`);
      }

      case 'api': {
        const method = positionals[1]?.toUpperCase();
        const urlPath = positionals[2];
        if (!method || !urlPath) throw new CliUsageError('Usage: octo api <GET|POST|PATCH|DELETE> <path> [--body JSON]');
        const bodyRaw = flagString(flags, 'body');
        let body: unknown = undefined;
        if (bodyRaw !== undefined) {
          try {
            body = JSON.parse(bodyRaw);
          } catch {
            throw new CliUsageError('--body must be valid JSON');
          }
        }
        print(await requestJson(method, urlPath, body));
        return 0;
      }

      default:
        throw new CliUsageError(`Unknown command "${cmd}". Run "octo --help" for usage.`);
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      stderr(`error: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof CliApiError) {
      if (jsonMode) {
        stderr(`${JSON.stringify({ error: err.message, status: err.status, details: err.payload })}\n`);
      } else {
        stderr(`error (HTTP ${err.status}): ${err.message}\n`);
      }
      return 1;
    }
    stderr(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

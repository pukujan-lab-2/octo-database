/**
 * Unit tests: the Octo MCP adapter, driven over a real MCP connection.
 *
 * These exercise the adapter the way an agent would: connect an MCP client to
 * the server over an in-memory transport, list the tools, and call them. The
 * point is that the adapter forwards to the API and reports the API's decision —
 * including a refusal, which must surface as a tool error rather than a success.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { OctoApi } from '../../src/mcp/client';
import { createOctoMcpServer, restrictToCapabilities, TOOL_ACTIONS } from '../../src/mcp/server';
import { OCTO_CAPABILITIES } from '../../src/api/capabilities';

function apiWith(status: number, body: string, calls: string[] = []): OctoApi {
  const fetchImpl = (async (url: unknown) => {
    calls.push(String(url));
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return new OctoApi({ baseUrl: 'http://octo.test', token: 'octo_live_acc_test', fetchImpl });
}

async function connect(api: OctoApi): Promise<Client> {
  const server = createOctoMcpServer(api);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'octo-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return content.map((part) => part.text).join('');
}

describe('Octo MCP adapter', () => {
  it('advertises the workspace tools an agent manages Octo with', async () => {
    const client = await connect(apiWith(200, '{}'));

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'create_prompt_version',
      'create_workspace',
      'delete_document',
      'delete_file',
      'delete_prompt',
      'download_file',
      'enable_ux_analytics',
      'execute_graph',
      'get_analytics_query_status',
      'get_analytics_result',
      'get_document',
      'get_ops_summary',
      'get_prompt',
      'get_trace_link',
      'get_ux_analytics',
      'graph_health',
      'graph_schema',
      'guide',
      'ingest_document',
      'link_documents',
      'list_analytics_schedules',
      'list_analytics_specs',
      'list_document_links',
      'list_documents',
      'list_files',
      'list_graph_namespaces',
      'list_ops_events',
      'list_pg_exports',
      'list_prompt_versions',
      'list_prompts',
      'list_workspaces',
      'mint_key',
      'project_graph',
      'provision_database',
      'query_belief_as_of',
      'query_claims_as_of',
      'query_dataset',
      'query_graph',
      'query_workspace',
      'query_workspace_database',
      'read_traces',
      'read_ux_analytics',
      'record_epistemic',
      'record_eval_scores',
      'register_analytics_spec',
      'register_dataset',
      'rename_document',
      'retry_job',
      'room_brief',
      'run_pg_export',
      'schedule_analytics',
      'schedule_pg_export',
      'set_room_brief',
      'tag_prompt_version',
      'unlink_documents',
      'upload_file',
      'upsert_graph',
      'whoami',
    ]);
  });

  it('returns the API payload for a tool call', async () => {
    const client = await connect(apiWith(200, '[{"id":"w1","name":"Backups"}]'));

    const result = await client.callTool({ name: 'list_workspaces', arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('Backups');
  });

  it('reports an API refusal as a tool error, not a success', async () => {
    const client = await connect(apiWith(403, '{"error":"FORBIDDEN: key is bound to another workspace"}'));

    const result = await client.callTool({
      name: 'list_files',
      arguments: { workspaceId: '00000000-0000-0000-0000-000000000000' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('403');
  });

  it('scopes a file listing to the requested workspace', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '[]', calls));

    await client.callTool({ name: 'list_files', arguments: { workspaceId: 'ws-42' } });

    expect(calls).toEqual(['http://octo.test/api/files?workspaceId=ws-42']);
  });

  it('creates a workspace and returns the one-time secret', async () => {
    const calls: string[] = [];
    const client = await connect(
      apiWith(201, '{"workspace":{"id":"w1"},"rawSecret":"octo_live_ws_secret"}', calls)
    );

    const result = await client.callTool({ name: 'create_workspace', arguments: { name: 'Project X' } });

    expect(calls).toEqual(['http://octo.test/api/workspaces']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('octo_live_ws_secret');
  });

  it('mints a key against the keys route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(201, '{"apiKey":{"id":"k1"},"rawSecret":"octo_live_ws_k"}', calls));

    const result = await client.callTool({
      name: 'mint_key',
      arguments: { name: 'project', workspaceId: 'w1', scopes: ['read', 'write', 'files'] },
    });

    expect(calls).toEqual(['http://octo.test/api/keys']);
    expect(result.isError).toBeFalsy();
  });

  it('downloads a file through the content route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, 'bytes', calls));

    const result = await client.callTool({
      name: 'download_file',
      arguments: { workspaceId: 'w1', fileId: 'f1' },
    });

    expect(calls).toEqual(['http://octo.test/api/files/content?workspaceId=w1&fileId=f1']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('"Ynl0ZXM="');
  });

  it('forwards optional variant on download_file to the content route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, 'bytes', calls));

    const result = await client.callTool({
      name: 'download_file',
      arguments: { workspaceId: 'w1', fileId: 'f1', variant: 'web_1080p' },
    });

    expect(calls).toEqual(['http://octo.test/api/files/content?workspaceId=w1&fileId=f1&variant=web_1080p']);
    expect(result.isError).toBeFalsy();
  });

  it('deletes a file through the file route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"success":true,"fileId":"f1"}', calls));

    const result = await client.callTool({
      name: 'delete_file',
      arguments: { workspaceId: 'w1', fileId: 'f1' },
    });

    expect(calls).toEqual(['http://octo.test/api/files/f1?workspaceId=w1']);
    expect(result.isError).toBeFalsy();
  });

  it('reports a delete refusal as a tool error', async () => {
    const client = await connect(apiWith(403, '{"error":"FORBIDDEN: delete scope required"}'));

    const result = await client.callTool({
      name: 'delete_file',
      arguments: { workspaceId: 'w1', fileId: 'f1' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('403');
  });

  it('reports a workspace-creation refusal as a tool error', async () => {
    const client = await connect(
      apiWith(403, '{"error":"FORBIDDEN: A workspace-scoped key cannot create workspaces"}')
    );

    const result = await client.callTool({ name: 'create_workspace', arguments: { name: 'Nope' } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('403');
  });

  it('reads the ops summary from the summary route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"failureCounts":[],"unhealthyJobs":[]}', calls));

    const result = await client.callTool({
      name: 'get_ops_summary',
      arguments: { workspaceId: 'ws-42' },
    });

    expect(calls).toEqual(['http://octo.test/api/ops/summary?workspaceId=ws-42']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('failureCounts');
  });

  it('filters ops events by error code through the events route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"events":[]}', calls));

    await client.callTool({
      name: 'list_ops_events',
      arguments: { workspaceId: 'w1', errorCode: 'INVALID_PAYLOAD' },
    });

    expect(calls).toEqual([
      'http://octo.test/api/ops/events?workspaceId=w1&errorCode=INVALID_PAYLOAD',
    ]);
  });

  it('retries a job through the retry route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"success":true,"jobId":"j1"}', calls));

    const result = await client.callTool({
      name: 'retry_job',
      arguments: { workspaceId: 'w1', jobId: 'j1' },
    });

    expect(calls).toEqual(['http://octo.test/api/jobs/j1/retry?workspaceId=w1']);
    expect(result.isError).toBeFalsy();
  });

  it('reads a workspace\'s traces through the read route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"data":[],"next_cursor":null}', calls));

    const result = await client.callTool({
      name: 'read_traces',
      arguments: { workspaceId: 'w1', resource: 'spans', query: { limit: 5, status_code: 'ERROR' } },
    });

    expect(calls).toEqual(['http://octo.test/api/workspaces/w1/otel/read/spans?limit=5&status_code=ERROR']);
    expect(result.isError).toBeFalsy();
  });

  it('records eval scores as span annotations', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"data":[]}', calls));

    const result = await client.callTool({
      name: 'record_eval_scores',
      arguments: {
        workspaceId: 'w1',
        scores: [{ span_id: 'abc', name: 'correctness', annotator_kind: 'LLM', result: { score: 1 } }],
      },
    });

    expect(calls).toEqual(['http://octo.test/api/workspaces/w1/otel/v1/span_annotations?sync=true']);
    expect(result.isError).toBeFalsy();
  });

  it('registers a dataset through the datasets route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(201, '{"datasetVersion":{"id":"v1"},"created":true}', calls));

    const result = await client.callTool({
      name: 'register_dataset',
      arguments: {
        workspaceId: 'w1',
        dataset: 'job-history',
        schema: [
          { name: 'job_type', type: 'TEXT' },
          { name: 'state', type: 'TEXT' },
          { name: 'created_at', type: 'TIMESTAMP' },
        ],
        provenance: { source: 'octo.jobs', exportedAt: '2026-10-19T00:00:00Z' },
        parts: [{ partition: '2026-01-31', dataBase64: 'UEFS' }],
      },
    });

    expect(calls).toEqual(['http://octo.test/api/workspaces/w1/datasets']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('datasetVersion');
  });

  it('submits a named query and polls its job', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(201, '{"job":{"id":"j1"},"created":true}', calls));

    await client.callTool({
      name: 'query_dataset',
      arguments: { workspaceId: 'w1', datasetVersionId: 'v1', querySpec: 'job-failures-by-type-month@1' },
    });
    await client.callTool({
      name: 'get_analytics_query_status',
      arguments: { workspaceId: 'w1', jobId: 'j1' },
    });

    expect(calls).toEqual([
      'http://octo.test/api/workspaces/w1/analytics/queries',
      'http://octo.test/api/workspaces/w1/analytics/queries/j1',
    ]);
  });

  it('fetches a result artifact through the results route', async () => {
    const calls: string[] = [];
    const client = await connect(
      apiWith(200, '{"result":{"id":"r1"},"downloadUrl":"/content","expiresInSeconds":0}', calls)
    );

    const result = await client.callTool({
      name: 'get_analytics_result',
      arguments: { workspaceId: 'w1', resultId: 'r1' },
    });

    expect(calls).toEqual(['http://octo.test/api/workspaces/w1/analytics/results/r1']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('downloadUrl');
  });

  it('reports an unconfigured analytics engine as a tool error, not a success', async () => {
    const client = await connect(apiWith(503, '{"error":"ANALYTICS_NOT_CONFIGURED"}'));

    const result = await client.callTool({
      name: 'query_dataset',
      arguments: { workspaceId: 'w1', datasetVersionId: 'v1', querySpec: 'job-failures-by-type-month@1' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('503');
  });

  it('reports a read-only key refused a retry as a tool error, not a success', async () => {
    // retry_job is the one place an agent gains a repair action; a read-only key
    // must be refused by the server (write scope + admin role), and that refusal
    // must surface as an error rather than a silent success.
    const client = await connect(
      apiWith(403, '{"error":"FORBIDDEN: write scope required"}')
    );

    const result = await client.callTool({
      name: 'retry_job',
      arguments: { workspaceId: 'w1', jobId: 'j1' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('403');
  });

  it('runs a graph query through the mediated graph route', async () => {
    const calls: string[] = [];
    const client = await connect(
      apiWith(200, '{"query":"MATCH (n) RETURN n","rows":[],"metadata":[]}', calls)
    );

    const result = await client.callTool({
      name: 'query_graph',
      arguments: { workspaceId: 'w1', query: 'MATCH (n) RETURN n', namespace: 'editorial', language: 'cypher' },
    });

    expect(calls).toEqual(['http://octo.test/api/graph/query']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('rows');
  });

  it('forwards execute_graph, upsert_graph, graph_schema, and list_graph_namespaces to the graph HTTP routes', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"ok":true}', calls));

    const execRes = await client.callTool({
      name: 'execute_graph',
      arguments: { workspaceId: 'w1', namespace: 'code', language: 'sql', command: 'CREATE VERTEX TYPE File IF NOT EXISTS' },
    });
    const upsertRes = await client.callTool({
      name: 'upsert_graph',
      arguments: {
        workspaceId: 'w1',
        namespace: 'editorial',
        nodes: [{ type: 'Person', key: 'p1', properties: { name: 'Ada' } }],
        edges: [],
      },
    });
    const schemaRes = await client.callTool({
      name: 'graph_schema',
      arguments: { workspaceId: 'w1', namespace: 'editorial' },
    });
    const nsRes = await client.callTool({
      name: 'list_graph_namespaces',
      arguments: { workspaceId: 'w1' },
    });

    expect(execRes.isError).toBeFalsy();
    expect(upsertRes.isError).toBeFalsy();
    expect(schemaRes.isError).toBeFalsy();
    expect(nsRes.isError).toBeFalsy();
    expect(calls).toEqual([
      'http://octo.test/api/graph/execute',
      'http://octo.test/api/graph/upsert',
      'http://octo.test/api/graph/schema?workspaceId=w1&namespace=editorial',
      'http://octo.test/api/graph/namespaces?workspaceId=w1',
    ]);
  });

  it('reports an unavailable graph engine as a tool error, not a success', async () => {
    // An unconfigured engine answers 503; the adapter must surface that as an
    // error rather than an empty success that reads as "the workspace has no graph".
    const client = await connect(apiWith(503, '{"error":"GRAPH_NOT_CONFIGURED"}'));

    const result = await client.callTool({
      name: 'query_graph',
      arguments: { workspaceId: 'w1', query: 'MATCH (n) RETURN n' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('503');
  });

  it('runs SQL against a workspace database through the query route', async () => {
    const calls: string[] = [];
    const client = await connect(
      apiWith(200, '{"columns":["n"],"rows":[{"n":1}],"rowCount":1,"statementCount":1,"truncated":false}', calls)
    );

    const result = await client.callTool({
      name: 'query_workspace_database',
      arguments: { workspaceId: 'w1', sql: 'SELECT 1 AS n' },
    });

    expect(calls).toEqual(['http://octo.test/api/workspaces/w1/query']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('rowCount');
  });

  it('reports a SQL error as a tool error, not a success', async () => {
    // A statement the database rejects must surface as an error rather than an
    // empty success that reads as "the query ran and returned nothing".
    const client = await connect(
      apiWith(400, '{"error":"SQL_ERROR","message":"syntax error at or near \\"SELEC\\"","code":"42601"}')
    );

    const result = await client.callTool({
      name: 'query_workspace_database',
      arguments: { workspaceId: 'w1', sql: 'SELEC 1' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('400');
  });

  it('lists a workspace\'s documents through the documents route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '[{"documentId":"d1","title":"Runbook"}]', calls));

    const result = await client.callTool({ name: 'list_documents', arguments: { workspaceId: 'w1' } });

    expect(calls).toEqual(['http://octo.test/api/rag/documents?workspaceId=w1']);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('Runbook');
  });

  it('renames a document through the rename route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"documentId":"d1","title":"New"}', calls));

    const result = await client.callTool({
      name: 'rename_document',
      arguments: { workspaceId: 'w1', documentId: 'd1', title: 'New' },
    });

    expect(calls).toEqual(['http://octo.test/api/rag/documents/d1/rename']);
    expect(result.isError).toBeFalsy();
  });

  it('deletes a document through the documents route', async () => {
    const calls: string[] = [];
    const client = await connect(apiWith(200, '{"documentId":"d1","deleted":true}', calls));

    const result = await client.callTool({
      name: 'delete_document',
      arguments: { workspaceId: 'w1', documentId: 'd1' },
    });

    expect(calls).toEqual(['http://octo.test/api/rag/documents/d1?workspaceId=w1']);
    expect(result.isError).toBeFalsy();
  });

  it('reports a document-delete refusal as a tool error, not a success', async () => {
    // Delete needs the delete scope plus an owner/admin role; a key refused it must
    // see an error rather than a silent success that reads as "the document is gone".
    const client = await connect(apiWith(403, '{"error":"FORBIDDEN: Owner or admin role required to delete documents"}'));

    const result = await client.callTool({
      name: 'delete_document',
      arguments: { workspaceId: 'w1', documentId: 'd1' },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('403');
  });
});

describe('Octo MCP tool surface', () => {
  it('maps every action it names onto a real capability', () => {
    const actions = new Set(OCTO_CAPABILITIES.map((capability) => capability.action));
    for (const [tool, action] of Object.entries(TOOL_ACTIONS)) {
      expect(actions.has(action), `${tool} -> ${action}`).toBe(true);
    }
  });

  it('lists only the tools the key can use', async () => {
    const granted = OCTO_CAPABILITIES.filter((c) => c.requiredScope === 'read').map((c) => ({ action: c.action }));
    const api = apiWith(200, JSON.stringify({ capabilities: granted }));
    const server = createOctoMcpServer(api);
    const hidden = await restrictToCapabilities(server, api);
    expect(hidden).toBeGreaterThan(0);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'octo-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toContain('list_workspaces');
    expect(names).toContain('whoami');
    expect(names).toContain('guide');
    expect(names).not.toContain('delete_file');
    expect(names).not.toContain('upload_file');
    expect(names).not.toContain('create_workspace');
  });

  it('keeps every tool when the capability lookup fails', async () => {
    const api = apiWith(500, 'nope');
    const server = createOctoMcpServer(api);
    expect(await restrictToCapabilities(server, api)).toBe(0);
  });

  it('answers guide with a topic list, then with a topic', async () => {
    const client = await connect(apiWith(200, '{}'));
    const list = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: {} })));
    expect(list.topics).toEqual(expect.arrayContaining(['analytics', 'ledger', 'rag', 'graph']));
    const one = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: { topic: 'analytics' } })));
    expect(one.guide).toContain('ws:<slug>@<n>');
    const ragGuide = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: { topic: 'rag' } })));
    expect(ragGuide.guide).toContain('includeMediaUrls');
    expect(ragGuide.guide).toContain('files');
    const graphGuide = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: { topic: 'graph' } })));
    expect(graphGuide.guide).toContain('ArcadeDB');
    expect(graphGuide.guide).toContain('upsert_graph');
  });

  it('advertises every topic guide serves, and explains the vault proxy to Octo', async () => {
    const client = await connect(apiWith(200, '{}'));
    const list = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: {} })));
    const guide = (await client.listTools()).tools.find((tool) => tool.name === 'guide')!;
    const described = JSON.stringify(guide);
    for (const topic of list.topics) expect(described).toContain(topic);
    expect(list.topics).toEqual(expect.arrayContaining(['traces', 'vault']));
    const vault = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: { topic: 'vault' } })));
    for (const part of ['octo_live_', 'octo_vault_', 'octo_tmp_', '/api/vault/open/lease', '/api/vault/proxy', 'x-octo-target', "Octo's own API", 'authScheme']) {
      expect(vault.guide).toContain(part);
    }
  });

  it('returns compact JSON', async () => {
    const client = await connect(apiWith(200, '{"a":1}'));
    expect(textOf(await client.callTool({ name: 'whoami', arguments: {} }))).toBe('{"a":1}');
  });
});

describe('Octo MCP analytics tools', () => {
  it('registers a spec and schedules it through the analytics routes', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = (async (url: unknown, init?: { method?: string; body?: string }) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const client = await connect(new OctoApi({ baseUrl: 'http://octo.test', token: 'octo_live_acc_test', fetchImpl }));

    await client.callTool({
      name: 'register_analytics_spec',
      arguments: { workspaceId: 'ws-1', slug: 'err', dataset: 'log', sql: 'SELECT 1 AS n', params: [] },
    });
    await client.callTool({
      name: 'schedule_analytics',
      arguments: {
        workspaceId: 'ws-1',
        spec: 'ws:err@1',
        dataset: 'log',
        everyMinutes: 60,
        sink: { table: 'err_by_hour', mode: 'replace' },
      },
    });
    await client.callTool({
      name: 'query_dataset',
      arguments: { workspaceId: 'ws-1', dataset: 'log', querySpec: 'ws:err@1', params: { since: '2026-01-01' } },
    });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://octo.test/api/workspaces/ws-1/analytics/specs',
      'POST http://octo.test/api/workspaces/ws-1/analytics/schedules',
      'POST http://octo.test/api/workspaces/ws-1/analytics/queries',
    ]);
    expect(calls[2]!.body).toEqual({ dataset: 'log', querySpec: 'ws:err@1', params: { since: '2026-01-01' } });
  });

  it('forwards optional DuckLake snapshotId and snapshotSeq on query_dataset', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = (async (url: unknown, init?: { method?: string; body?: string }) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
      return new Response('{"job":{"id":"j2"},"created":true}', { status: 201 });
    }) as unknown as typeof fetch;
    const client = await connect(new OctoApi({ baseUrl: 'http://octo.test', token: 'octo_live_acc_test', fetchImpl }));

    await client.callTool({
      name: 'query_dataset',
      arguments: {
        workspaceId: 'ws-1',
        dataset: 'log',
        querySpec: 'ws:err@1',
        snapshotId: '11111111-1111-4111-8111-111111111111',
        snapshotSeq: 3,
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      dataset: 'log',
      querySpec: 'ws:err@1',
      snapshotId: '11111111-1111-4111-8111-111111111111',
      snapshotSeq: 3,
    });
  });
});

describe('Octo MCP room brief (#107)', () => {
  const WS = '11111111-1111-4111-8111-111111111111';

  /** Answers /api/me with a bound workspace (or none) and records every call. */
  function briefApi(bound: string | null, calls: Array<{ method: string; url: string; body?: string }>): OctoApi {
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(url), body: init?.body as string | undefined });
      if (String(url).endsWith('/api/me')) {
        return new Response(JSON.stringify({ workspace: bound ? { id: bound, role: 'owner' } : null }), { status: 200 });
      }
      if (method === 'PATCH') {
        return new Response(JSON.stringify({ workspaceId: WS, brief: 'new', briefUpdatedBy: { keyName: 'chatgpt' } }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({ id: WS, name: 'chatgpt', slug: 'chatgpt', brief: 'Products: Octo.', briefUpdatedAt: null }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    return new OctoApi({ baseUrl: 'http://octo.test', token: 'octo_live_ws_test', fetchImpl });
  }

  it('tells the agent at connect time to read the brief first', async () => {
    const client = await connect(apiWith(200, '{}'));
    const instructions = client.getInstructions() ?? '';
    expect(instructions.startsWith('Before you act or advise, call room_brief')).toBe(true);
    expect(instructions).toContain('set_room_brief');
  });

  it("reads the bound workspace's brief live when no workspaceId is given", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const client = await connect(briefApi(WS, calls));

    const result = await client.callTool({ name: 'room_brief', arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(calls.map((call) => call.url)).toEqual(['http://octo.test/api/me', `http://octo.test/api/workspaces/${WS}`]);
    expect(JSON.parse(textOf(result))).toMatchObject({ workspaceId: WS, name: 'chatgpt', brief: 'Products: Octo.' });
  });

  it('asks an account-wide token for a workspaceId instead of guessing', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const client = await connect(briefApi(null, calls));

    const result = await client.callTool({ name: 'room_brief', arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pass workspaceId');
  });

  it('sets and clears the brief with PATCH on the workspace', async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    const client = await connect(briefApi(WS, calls));

    await client.callTool({ name: 'set_room_brief', arguments: { workspaceId: WS, brief: 'new' } });
    await client.callTool({ name: 'set_room_brief', arguments: { workspaceId: WS, brief: null } });

    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      ['PATCH', `http://octo.test/api/workspaces/${WS}`, '{"brief":"new"}'],
      ['PATCH', `http://octo.test/api/workspaces/${WS}`, '{"brief":null}'],
    ]);
  });

  it('reports a refused brief change as a tool error', async () => {
    const client = await connect(apiWith(403, '{"error":"FORBIDDEN: Key restricted to different workspace"}'));
    const result = await client.callTool({ name: 'set_room_brief', arguments: { workspaceId: WS, brief: 'x' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('403');
  });
});

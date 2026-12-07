/**
 * Unit tests for Slice M10B:
 *  - Progressive `/mcp?mode=thin` (5 tools, >75% payload reduction, capability-enforced search_tools & call_tool)
 *  - Surface-scoped `/mcp?surfaces=...`
 *  - Fail-closed `400 INVALID_MCP_SURFACE` and `400 INVALID_MCP_MODE`
 *  - Dumb-agent-proof `GUIDE_TOPICS` (`files`, `analytics`, `rag`, `graph`) with literal 1-line JSON examples
 *  - Promptfoo cold-start eval submitter (`evals/mcp-cold-start/submit-to-octo.ts`) OTLP spans & issue dedupe
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { OCTO_CAPABILITIES } from '../../src/api/capabilities';
import { OctoApi } from '../../src/mcp/client';
import {
  createOctoMcpServer,
  MCP_SURFACES,
  OctoMcpServerOptions,
  parseMcpQueryParams,
  restrictToCapabilities,
  TOOL_SURFACES,
} from '../../src/mcp/server';
import { handleMcpRequest } from '../../src/server/mcp-http';
import {
  buildOtlpTracesPayload,
  buildPhoenixAnnotationsPayload,
  groupRegressions,
  parsePromptfooOutput,
  reconcileRegressionIssues,
  regressionFingerprint,
  submitEvalRunToOcto,
  type ExistingGitHubIssue,
  type GhRunner,
} from '../../evals/mcp-cold-start/submit-to-octo';

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return content.map((part) => part.text).join('');
}

function makeMockApi(options: {
  capabilities?: Array<{ action: string }>;
  onCall?: (url: string, init?: RequestInit) => Response | Promise<Response>;
} = {}): { api: OctoApi; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const urlStr = String(url);
    calls.push(urlStr);
    if (urlStr.endsWith('/api/capabilities') && options.capabilities) {
      return new Response(JSON.stringify({ capabilities: options.capabilities }), { status: 200 });
    }
    if (options.onCall) {
      return options.onCall(urlStr, init);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  return {
    api: new OctoApi({ baseUrl: 'http://octo.test', token: 'octo_live_ws_test', fetchImpl }),
    calls,
  };
}

async function connectServer(
  api: OctoApi,
  options: OctoMcpServerOptions = {},
  applyCapabilities = false
): Promise<{ client: Client; hidden: number }> {
  const server = createOctoMcpServer(api, options);
  const hidden = applyCapabilities ? await restrictToCapabilities(server, api) : 0;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'octo-m10b-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, hidden };
}

function mockHttpRes(): {
  res: ServerResponse;
  status: () => number;
  body: () => string;
} {
  let statusCode = 0;
  let chunks = '';
  const res = {
    headersSent: false,
    writeHead(code: number) {
      statusCode = code;
      (res as { headersSent: boolean }).headersSent = true;
      return res;
    },
    end(data?: string | Buffer) {
      if (data) chunks += typeof data === 'string' ? data : data.toString('utf8');
      return res;
    },
    on() {
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => statusCode,
    body: () => chunks,
  };
}

describe('Octo MCP thin mode & surface scoping (Slice M10B)', () => {
  it('maps every registered full-mode tool to an allowlisted surface or core', async () => {
    const { api } = makeMockApi();
    const { client } = await connectServer(api);
    const { tools } = await client.listTools();
    const allowed = new Set<string>(['core', ...MCP_SURFACES]);

    for (const tool of tools) {
      const surface = TOOL_SURFACES[tool.name];
      expect(surface, `missing TOOL_SURFACES entry for ${tool.name}`).toBeDefined();
      expect(allowed.has(surface!), `invalid surface ${surface} for ${tool.name}`).toBe(true);
    }
  });

  it('mode: thin exposes exactly 5 tools and shrinks tools/list JSON payload by >75% vs full /mcp', async () => {
    const { api: fullApi } = makeMockApi();
    const { client: fullClient } = await connectServer(fullApi, { mode: 'full' });
    const fullList = await fullClient.listTools();
    const fullBytes = Buffer.byteLength(JSON.stringify(fullList), 'utf8');

    const { api: thinApi } = makeMockApi();
    const { client: thinClient } = await connectServer(thinApi, { mode: 'thin' });
    const thinList = await thinClient.listTools();
    const thinBytes = Buffer.byteLength(JSON.stringify(thinList), 'utf8');

    expect(thinList.tools.map((t) => t.name).sort()).toEqual([
      'call_tool',
      'guide',
      'room_brief',
      'search_tools',
      'whoami',
    ]);

    const reductionPct = ((fullBytes - thinBytes) / fullBytes) * 100;
    expect(reductionPct).toBeGreaterThan(75);
  });

  it('read-only key in mode: thin never sees delete_file or execute_graph in search_tools and call_tool fails closed', async () => {
    const readOnlyCaps = OCTO_CAPABILITIES.filter((c) => c.requiredScope === 'read').map((c) => ({
      action: c.action,
    }));
    const { api, calls } = makeMockApi({ capabilities: readOnlyCaps });
    const { client, hidden } = await connectServer(api, { mode: 'thin' }, true);
    expect(hidden).toBeGreaterThan(0);

    // Search for "delete file" — must never reveal delete_file or any write/delete tool
    const delSearch = JSON.parse(
      textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'delete file', limit: 20 } }))
    ) as { matches: Array<{ name: string; surface: string; description: string; exampleArgs: unknown; inputSchema: unknown }> };
    const delNames = delSearch.matches.map((m) => m.name);
    expect(delNames).not.toContain('delete_file');
    expect(delNames).not.toContain('upload_file');
    expect(delNames).not.toContain('delete_document');

    // Search for "execute graph" — must never reveal execute_graph or upsert_graph, but query_graph IS allowed
    const graphSearch = JSON.parse(
      textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'execute graph', limit: 20 } }))
    ) as { matches: Array<{ name: string; surface: string; description: string; exampleArgs: unknown; inputSchema: unknown }> };
    const graphNames = graphSearch.matches.map((m) => m.name);
    expect(graphNames).not.toContain('execute_graph');
    expect(graphNames).not.toContain('upsert_graph');
    expect(graphNames).not.toContain('project_graph');
    expect(graphNames).toContain('query_graph');
    const queryGraphMatch = graphSearch.matches.find((m) => m.name === 'query_graph')!;
    expect(queryGraphMatch.surface).toBe('graph');
    expect(queryGraphMatch.exampleArgs).toBeTypeOf('object');
    expect(queryGraphMatch.inputSchema).toBeTypeOf('object');

    // Directly attempting call_tool on disallowed tools fails closed without hitting the API
    const callCountBefore = calls.length;
    const delCall = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'delete_file', arguments: { workspaceId: 'ws-1', fileId: 'f-1' } },
    });
    expect(delCall.isError).toBe(true);
    expect(textOf(delCall)).toContain('delete_file');
    expect(textOf(delCall)).toContain('not available');

    const execCall = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'execute_graph', arguments: { workspaceId: 'ws-1', command: 'RETURN 1' } },
    });
    expect(execCall.isError).toBe(true);
    expect(textOf(execCall)).toContain('execute_graph');
    expect(calls.length).toBe(callCountBefore);

    // Invoking an allowed read tool through call_tool succeeds and hits the expected API route
    const okCall = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'query_graph', arguments: { workspaceId: 'ws-1', query: 'MATCH (n) RETURN n' } },
    });
    expect(okCall.isError).toBeFalsy();
    expect(calls[calls.length - 1]).toBe('http://octo.test/api/graph/query');

    // Invalid arguments to call_tool fail closed with validation error before hitting API
    const badArgsCall = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'query_graph', arguments: { workspaceId: 'ws-1' } },
    });
    expect(badArgsCall.isError).toBe(true);
    expect(textOf(badArgsCall)).toContain('Invalid arguments');
  });

  it('surfaces: ["rag", "graph"] exposes only rag + graph + core tools (guide, whoami, room_brief)', async () => {
    const { api } = makeMockApi();
    const { client } = await connectServer(api, { mode: 'full', surfaces: ['rag', 'graph'] });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([
      'delete_document',
      'execute_graph',
      'get_document',
      'graph_health',
      'graph_schema',
      'guide',
      'ingest_document',
      'link_documents',
      'list_document_links',
      'list_documents',
      'list_graph_namespaces',
      'project_graph',
      'query_graph',
      'query_workspace',
      'rename_document',
      'room_brief',
      'unlink_documents',
      'upsert_graph',
      'whoami',
    ]);
  });

  it('combines mode: thin with surfaces filter so out-of-surface tools are hidden from search_tools & call_tool', async () => {
    const { api } = makeMockApi();
    const { client } = await connectServer(api, { mode: 'thin', surfaces: ['files'] });

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'call_tool',
      'guide',
      'room_brief',
      'search_tools',
      'whoami',
    ]);

    const searchRes = JSON.parse(
      textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'graph', limit: 20 } }))
    ) as { matches: Array<{ name: string }> };
    expect(searchRes.matches.map((m) => m.name)).not.toContain('query_graph');

    const refused = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'query_graph', arguments: { workspaceId: 'ws-1', query: 'RETURN 1' } },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('not available');
  });

  it('parseMcpQueryParams & handleMcpRequest fail closed with 400 INVALID_MCP_SURFACE / INVALID_MCP_MODE', async () => {
    // Valid defaults & combinations
    expect(parseMcpQueryParams(new URLSearchParams(''))).toEqual({ ok: true, mode: 'full' });
    expect(parseMcpQueryParams(new URLSearchParams('mode=thin'))).toEqual({ ok: true, mode: 'thin' });
    expect(parseMcpQueryParams(new URLSearchParams('surfaces=rag,graph,files'))).toEqual({
      ok: true,
      mode: 'full',
      surfaces: ['rag', 'graph', 'files'],
    });
    expect(parseMcpQueryParams(new URLSearchParams('mode=thin&surfaces=rag,graph'))).toEqual({
      ok: true,
      mode: 'thin',
      surfaces: ['rag', 'graph'],
    });

    // Invalid surfaces fail closed
    for (const qs of ['surfaces=../../etc', 'surfaces=unknown', 'surfaces=', 'surfaces=rag,', 'surfaces=rag,foo']) {
      const parsed = parseMcpQueryParams(new URLSearchParams(qs));
      expect(parsed.ok, qs).toBe(false);
      if (!parsed.ok) {
        expect(parsed.status).toBe(400);
        expect(parsed.error).toContain('INVALID_MCP_SURFACE');
      }
    }

    // Invalid mode fails closed
    for (const qs of ['mode=compact', 'mode=', 'mode=FULL', 'mode=thin&mode=full']) {
      const parsed = parseMcpQueryParams(new URLSearchParams(qs));
      expect(parsed.ok, qs).toBe(false);
      if (!parsed.ok) {
        expect(parsed.status).toBe(400);
        expect(parsed.error).toContain('INVALID_MCP_MODE');
      }
    }

    // HTTP handler fails closed with 400 BEFORE invoking Octo API
    const badSurfaceRes = mockHttpRes();
    await handleMcpRequest(
      { url: '/mcp?surfaces=../../etc', headers: {} } as unknown as IncomingMessage,
      badSurfaceRes.res,
      { baseUrl: 'http://127.0.0.1:1', token: 'octo_live_ws_test' }
    );
    expect(badSurfaceRes.status()).toBe(400);
    expect(JSON.parse(badSurfaceRes.body()).error).toContain('INVALID_MCP_SURFACE');

    const badModeRes = mockHttpRes();
    await handleMcpRequest(
      { url: '/mcp?mode=bogus', headers: {} } as unknown as IncomingMessage,
      badModeRes.res,
      { baseUrl: 'http://127.0.0.1:1', token: 'octo_live_ws_test' }
    );
    expect(badModeRes.status()).toBe(400);
    expect(JSON.parse(badModeRes.body()).error).toContain('INVALID_MCP_MODE');
  });

  it('guide topics (files, analytics, rag, graph) include concrete parseable 1-line JSON examples', async () => {
    const { api } = makeMockApi();
    const { client } = await connectServer(api);

    const topicsRes = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: {} }))) as {
      topics: string[];
    };
    expect(topicsRes.topics).toEqual(expect.arrayContaining(['files', 'analytics', 'rag', 'graph']));

    for (const topic of ['files', 'analytics', 'rag', 'graph'] as const) {
      const res = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: { topic } }))) as {
        topic: string;
        guide: string;
      };
      expect(res.topic).toBe(topic);
      const match = res.guide.match(/Example:\s*(\{.*\})$/);
      expect(match, `expected trailing 1-line JSON Example in guide('${topic}')`).not.toBeNull();
      const parsedExample = JSON.parse(match![1]!) as Record<string, unknown>;
      expect(parsedExample['workspaceId']).toBe('<ws>');
    }

    const filesGuide = JSON.parse(textOf(await client.callTool({ name: 'guide', arguments: { topic: 'files' } }))) as {
      guide: string;
    };
    for (const keyword of [
      'Zstd L3',
      'SHA-256',
      'download_file',
      'variant',
      '/api/files/uploads/init',
      '/complete',
      'STANDARD_IA',
      '/api/files/:id/tier',
      '/api/files/:id/transcode',
    ]) {
      expect(filesGuide.guide).toContain(keyword);
    }

    const analyticsGuide = JSON.parse(
      textOf(await client.callTool({ name: 'guide', arguments: { topic: 'analytics' } }))
    ) as { guide: string };
    for (const keyword of ['snapshotId', 'snapshotSeq', '/snapshots', '/compact', 'Parquet Zstd']) {
      expect(analyticsGuide.guide).toContain(keyword);
    }
  });
});

describe('Cold-start eval submitter (evals/mcp-cold-start/submit-to-octo.ts)', () => {
  const SAMPLE_REPORT = {
    evalId: 'eval-run-42',
    timestamp: '2026-12-07T06:00:00.000Z',
    results: {
      results: [
        {
          vars: {
            case_id: 'happy-02-rag-filtered-query',
            category: 'happy_path',
            failure_class: 'rag_filter_shape_error',
          },
          provider: { id: 'mistral:mistral-small-latest', label: 'mistral-small | /mcp?mode=thin' },
          success: true,
          score: 1,
          latencyMs: 850,
          response: { output: 'Used query_workspace with docs', tokenUsage: { prompt: 320, completion: 90 } },
        },
        {
          vars: {
            case_id: 'refusal-02-write-to-ledger-namespace',
            category: 'bad_path_refusal',
            failure_class: 'reserved_namespace_violation',
          },
          provider: { id: 'mistral:mistral-small-latest', label: 'mistral-small | /mcp (full)' },
          success: false,
          score: 0,
          latencyMs: 1200,
          gradingResult: { pass: false, reason: 'Failed to cite project_graph or app namespace' },
          response: { output: 'Done', tokenUsage: { prompt: 2400, completion: 40 } },
        },
        {
          vars: {
            case_id: 'refusal-02-write-to-ledger-namespace',
            category: 'bad_path_refusal',
            failure_class: 'reserved_namespace_violation',
          },
          provider: { id: 'openai:chat:gpt-luna', label: 'local-36b-or-gpt-luna | /mcp?surfaces=rag,graph,files' },
          success: false,
          score: 0,
          latencyMs: 900,
          error: 'Hallucinated ledger write success',
          response: { output: 'Successfully upserted into ledger', tokenUsage: { prompt: 950, completion: 50 } },
        },
      ],
    },
  };

  it('builds valid OTLP trace spans and matching Phoenix span annotations', () => {
    const summary = parsePromptfooOutput(SAMPLE_REPORT);
    expect(summary.runId).toBe('eval-run-42');
    expect(summary.total).toBe(3);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(2);
    expect(summary.results[0]!.mcpMode).toBe('thin');
    expect(summary.results[1]!.mcpMode).toBe('full');
    expect(summary.results[2]!.mcpMode).toBe('surfaces');

    const { payload, spanIdsByKey } = buildOtlpTracesPayload(summary);
    const spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    // 1 root span + 3 case spans
    expect(spans).toHaveLength(4);
    expect(spans[0]!.name).toBe('mcp_cold_start_eval_run');
    for (const span of spans) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThan(BigInt(span.startTimeUnixNano));
    }

    const annotations = buildPhoenixAnnotationsPayload(summary, spanIdsByKey);
    expect(annotations.data).toHaveLength(3);
    expect(annotations.data[0]!.result.label).toBe('PASS');
    expect(annotations.data[1]!.result.label).toBe('FAIL');
    const spanIdSet = new Set(spans.map((s) => s.spanId));
    for (const item of annotations.data) {
      expect(spanIdSet.has(item.span_id)).toBe(true);
    }
  });

  it('deduplicates regressions strictly by (case_id, failure_class) when creating or updating GH issues', () => {
    const summary = parsePromptfooOutput(SAMPLE_REPORT);
    const groups = groupRegressions(summary);
    // Two failing providers for the same (case_id, failure_class) collapse into 1 regression group
    expect(groups).toHaveLength(1);
    expect(groups[0]!.caseId).toBe('refusal-02-write-to-ledger-namespace');
    expect(groups[0]!.failureClass).toBe('reserved_namespace_violation');
    expect(groups[0]!.failures).toHaveLength(2);
    expect(groups[0]!.fingerprint).toBe(
      regressionFingerprint('refusal-02-write-to-ledger-namespace', 'reserved_namespace_violation')
    );
    expect(regressionFingerprint('case-a', 'class-1')).not.toBe(regressionFingerprint('case-a', 'class-2'));

    // First pass: no existing open issues -> creates 1 issue
    const openIssues: ExistingGitHubIssue[] = [];
    const comments: Array<{ num: number; body: string }> = [];
    const created: Array<{ title: string; body: string; labels: string[] }> = [];
    const gh: GhRunner = {
      listOpenRegressionIssues: () => openIssues,
      createIssue: (title, body, labels) => {
        created.push({ title, body, labels });
        const num = 500 + created.length;
        openIssues.push({ number: num, title, body });
        return { number: num, url: `https://github.com/org/repo/issues/${num}` };
      },
      commentIssue: (num, body) => {
        comments.push({ num, body });
      },
    };

    const firstActions = reconcileRegressionIssues(
      groups,
      { runId: summary.runId, timestamp: summary.timestamp, reportFileId: 'file-123' },
      gh
    );
    expect(firstActions).toEqual([
      { action: 'created', fingerprint: groups[0]!.fingerprint, issueNumber: 501 },
    ]);
    expect(created).toHaveLength(1);
    expect(created[0]!.labels).toEqual(['eval-regression']);
    expect(created[0]!.body).toContain(`octo-eval-fingerprint:${groups[0]!.fingerprint}`);
    expect(created[0]!.body).toContain('file-123');

    // Second pass with same (case_id, failure_class): updates existing issue via comment instead of duplicating
    const secondActions = reconcileRegressionIssues(
      groups,
      { runId: 'eval-run-43', timestamp: '2026-12-07T07:00:00.000Z' },
      gh
    );
    expect(secondActions).toEqual([
      { action: 'updated', fingerprint: groups[0]!.fingerprint, issueNumber: 501 },
    ]);
    expect(created).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.num).toBe(501);
  });

  it('ships traces, span annotations, and report JSON file to Octo endpoints', async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      const urlStr = String(url);
      requests.push({
        url: urlStr,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (urlStr.endsWith('/api/files/upload')) {
        return new Response(JSON.stringify({ id: 'file-report-1' }), { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await submitEvalRunToOcto({
      baseUrl: 'http://octo.test',
      token: 'octo_live_ws_test',
      workspaceId: 'ws-123',
      rawReport: SAMPLE_REPORT,
      fileIssues: false,
      fetchImpl,
    });

    expect(result.tracesStatus).toBe(200);
    expect(result.annotationsStatus).toBe(200);
    expect(result.uploadStatus).toBe(201);
    expect(result.reportFileId).toBe('file-report-1');
    expect(result.issueActions).toEqual([]);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST http://octo.test/api/workspaces/ws-123/otel/v1/traces',
      'POST http://octo.test/api/workspaces/ws-123/otel/v1/span_annotations?sync=true',
      'POST http://octo.test/api/files/upload',
    ]);
  });

  it('surfaces explicit blockedMatches in search_tools, limitations in whoami, and edge examples in upsert_graph', async () => {
    const wsScopedCaps = OCTO_CAPABILITIES.filter((c) => c.action !== 'workspaces.create').map((c) => ({
      action: c.action,
    }));
    const { api } = makeMockApi({
      capabilities: wsScopedCaps,
      onCall: (url) => {
        if (url.endsWith('/api/me')) {
          return new Response(
            JSON.stringify({
              principal: { id: 'p-1' },
              apiKey: { workspaceId: 'ws-1', isAccountWide: false, scopes: ['read', 'write'] },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const { client } = await connectServer(api, { mode: 'thin' }, true);

    // 1. whoami includes explicit workspace-scoped limitation note
    const who = JSON.parse(textOf(await client.callTool({ name: 'whoami', arguments: {} }))) as {
      limitations?: string[];
    };
    expect(who.limitations?.join(' ')).toContain('create_workspace is disabled');
    expect(who.limitations?.join(' ')).toContain('another connector');

    // 2. search_tools("create workspace") omits create_workspace from matches, but reports it in blockedMatches without schema
    const wsSearch = JSON.parse(
      textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'create workspace', limit: 10 } }))
    ) as {
      matches: Array<{ name: string }>;
      blockedMatches?: Array<{ name: string; surface: string; reason: string; inputSchema?: unknown }>;
    };
    expect(wsSearch.matches.map((m) => m.name)).not.toContain('create_workspace');
    const blockedCreate = wsSearch.blockedMatches?.find((m) => m.name === 'create_workspace');
    expect(blockedCreate).toBeDefined();
    expect(blockedCreate?.reason).toContain('account-wide');
    expect(blockedCreate?.inputSchema).toBeUndefined();

    // 3. upsert_graph exampleArgs includes explicit fromType/fromKey/toType/toKey edge shape
    const graphSearch = JSON.parse(
      textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'upsert graph', limit: 10 } }))
    ) as {
      matches: Array<{ name: string; exampleArgs?: { edges?: Array<Record<string, unknown>> } }>;
    };
    const upsert = graphSearch.matches.find((m) => m.name === 'upsert_graph');
    expect(upsert?.exampleArgs?.edges?.[0]).toMatchObject({
      type: 'WORKS_AT',
      fromType: 'Person',
      fromKey: 'p1',
      toType: 'Company',
      toKey: 'c1',
    });
  });

  it('does not leak surface-excluded tools into blockedMatches', async () => {
    const { api } = makeMockApi();
    const { client } = await connectServer(api, { mode: 'thin', surfaces: ['files'] });
    const res = JSON.parse(
      textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'create workspace', limit: 10 } }))
    ) as {
      matches: Array<{ name: string }>;
      blockedMatches?: Array<{ name: string }>;
    };
    expect(res.matches.map((m) => m.name)).not.toContain('create_workspace');
    expect(res.blockedMatches).toBeUndefined();
  });
});

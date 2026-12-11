/**
 * Octo CLI & Phoenix prompt builder unit tests.
 */

import { describe, expect, it, vi } from 'vitest';
import { parseCliArgs, runOctoCli } from '../../src/cli/index';
import { buildPhoenixPromptVersionData } from '../../src/lib/phoenix-prompts';

const WS = '11111111-1111-4111-8111-111111111111';

function createHarness(
  responses: Array<{ status?: number; body?: unknown; raw?: Buffer }>,
  env: Record<string, string | undefined> = {
    OCTO_URL: 'https://octo.example.test',
    OCTO_API_KEY: 'octo_live_ws_test123',
    OCTO_WORKSPACE_ID: WS,
  }
) {
  let out = '';
  let err = '';
  let callIndex = 0;
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const writtenFiles = new Map<string, Buffer>();
  const mockFiles = new Map<string, Buffer>();

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, headers, body: init?.body });
    const spec = responses[callIndex++] ?? { status: 200, body: { ok: true } };
    const status = spec.status ?? 200;
    if (spec.raw) {
      return new Response(new Uint8Array(spec.raw), { status });
    }
    return new Response(status === 204 ? null : JSON.stringify(spec.body ?? {}), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  return {
    calls,
    writtenFiles,
    mockFiles,
    get stdout() {
      return out;
    },
    get stderr() {
      return err;
    },
    run: (argv: string[]) =>
      runOctoCli(argv, {
        env,
        fetchImpl,
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        readFile: async (p) => {
          const buf = mockFiles.get(p);
          if (!buf) throw new Error(`ENOENT: ${p}`);
          return buf;
        },
        writeFile: async (p, data) => {
          writtenFiles.set(p, data);
        },
      }),
  };
}

describe('Octo CLI', () => {
  it('parses value flags, equals syntax, short flags, and positionals cleanly', () => {
    const parsed = parseCliArgs(['rag', 'query', 'hello', 'world', '--collection', 'docs', '--limit=5', '--json', '-o', 'out.bin']);
    expect(parsed.positionals).toEqual(['rag', 'query', 'hello', 'world']);
    expect(parsed.flags).toMatchObject({ collection: 'docs', limit: '5', json: true, out: 'out.bin' });
  });

  it('prints usage help on --help or no arguments and exits 0', async () => {
    const h = createHarness([]);
    expect(await h.run(['--help'])).toBe(0);
    expect(h.stdout).toContain('Octo CLI');
    expect(h.stdout).toContain('prompts');
    expect(h.calls).toHaveLength(0);
  });

  it('exits 2 with clear guidance when OCTO_URL or OCTO_API_KEY is missing', async () => {
    const h1 = createHarness([], {});
    expect(await h1.run(['health'])).toBe(2);
    expect(h1.stderr).toContain('OCTO_URL');

    const h2 = createHarness([], { OCTO_URL: 'https://octo.example.test' });
    expect(await h2.run(['whoami'])).toBe(2);
    expect(h2.stderr).toContain('OCTO_API_KEY');
  });

  it('calls /health without auth and auto-infers workspace ID from /api/me when omitted', async () => {
    const hHealth = createHarness([{ body: { status: 'ok' } }], { OCTO_URL: 'https://octo.example.test' });
    expect(await hHealth.run(['health', '--json'])).toBe(0);
    expect(JSON.parse(hHealth.stdout)).toEqual({ status: 'ok' });
    expect(hHealth.calls[0]?.headers).toEqual({});

    const hInfer = createHarness(
      [{ body: { apiKey: { workspaceId: WS } } }, { body: { files: [] } }],
      { OCTO_URL: 'https://octo.example.test', OCTO_API_KEY: 'octo_live_ws_abc' }
    );
    expect(await hInfer.run(['files', 'list', '--json'])).toBe(0);
    expect(hInfer.calls[0]?.url).toBe('https://octo.example.test/api/me');
    expect(hInfer.calls[1]?.url).toBe(`https://octo.example.test/api/files?workspaceId=${WS}`);
  });

  it('runs rag query, sql with params, and graph query commands cleanly', async () => {
    const h = createHarness([
      { body: { matches: [{ chunkId: 'c1' }] } },
      { body: { rows: [{ count: 42 }] } },
      { body: { rows: [{ n: 'Port' }] } },
    ]);

    expect(await h.run(['rag', 'query', 'port', 'disruption', '--collection', 'docs', '--space', 'both', '--media', '--json'])).toBe(0);
    const ragBody = JSON.parse(String(h.calls[0]?.body));
    expect(ragBody).toEqual({
      workspaceId: WS,
      query: 'port disruption',
      space: 'both',
      includeMediaUrls: true,
      filter: { collection: 'docs' },
    });

    expect(await h.run(['sql', 'SELECT count(*) FROM items WHERE status = $1', '--params', '["active"]', '--json'])).toBe(0);
    const sqlBody = JSON.parse(String(h.calls[1]?.body));
    expect(sqlBody).toEqual({ sql: 'SELECT count(*) FROM items WHERE status = $1', params: ['active'] });

    expect(await h.run(['graph', 'query', 'MATCH (n) RETURN n LIMIT 5', '--ns', 'supply', '--lang', 'opencypher', '--json'])).toBe(0);
    const graphBody = JSON.parse(String(h.calls[2]?.body));
    expect(graphBody).toEqual({
      workspaceId: WS,
      query: 'MATCH (n) RETURN n LIMIT 5',
      language: 'opencypher',
      namespace: 'supply',
    });
  });

  it('creates, tags, fetches, lists versions, and deletes workspace-isolated Phoenix prompts', async () => {
    const h = createHarness([
      { body: { data: { id: 'ver-1' } } }, // POST /prompts
      { status: 204 }, // POST /prompt_versions/ver-1/tags
      { body: { data: { id: 'ver-1', model_name: 'gpt-4o-mini' } } }, // GET /prompts/rag-answer/tags/production
      { body: { data: [{ id: 'ver-1' }] } }, // GET /prompts/rag-answer/versions
      { status: 204 }, // DELETE /prompts/rag-answer
    ]);

    expect(
      await h.run([
        'prompts',
        'create',
        'rag-answer',
        '--system',
        'Answer from sources only.',
        '--user',
        'Question: {{q}}',
        '--model',
        'gpt-4o-mini',
        '--tag',
        'production',
        '--json',
      ])
    ).toBe(0);

    const createPayload = JSON.parse(String(h.calls[0]?.body));
    expect(h.calls[0]?.url).toBe(`https://octo.example.test/api/workspaces/${WS}/otel/v1/prompts`);
    expect(createPayload.prompt.name).toBe('rag-answer');
    expect(createPayload.version.template.messages).toHaveLength(2);
    expect(h.calls[1]?.url).toBe(`https://octo.example.test/api/workspaces/${WS}/otel/v1/prompt_versions/ver-1/tags`);
    expect(JSON.parse(String(h.calls[1]?.body))).toEqual({ name: 'production' });

    expect(await h.run(['prompts', 'get', 'rag-answer', '--tag', 'production', '--json'])).toBe(0);
    expect(h.calls[2]?.url).toBe(`https://octo.example.test/api/workspaces/${WS}/otel/v1/prompts/rag-answer/tags/production`);

    expect(await h.run(['prompts', 'versions', 'rag-answer', '--json'])).toBe(0);
    expect(h.calls[3]?.url).toBe(`https://octo.example.test/api/workspaces/${WS}/otel/v1/prompts/rag-answer/versions`);

    expect(await h.run(['prompts', 'delete', 'rag-answer', '--json'])).toBe(0);
    expect(h.calls[4]?.method).toBe('DELETE');
  });

  it('supports file upload, download to disk with variant, and structured JSON error exit codes', async () => {
    const h = createHarness([
      { body: { id: 'file-1', filename: 'note.txt' } },
      { raw: Buffer.from('hello world') },
      { status: 403, body: { error: 'FORBIDDEN' } },
    ]);
    h.mockFiles.set('/tmp/note.txt', Buffer.from('hello world'));

    expect(await h.run(['files', 'upload', '/tmp/note.txt', '--mime', 'text/plain', '--json'])).toBe(0);
    expect(h.calls[0]?.url).toContain('/api/files/upload?');
    expect(h.calls[0]?.headers['content-type']).toBe('text/plain');

    expect(await h.run(['files', 'download', 'file-1', '--variant', 'web_webp', '-o', '/tmp/out.webp', '--json'])).toBe(0);
    expect(h.writtenFiles.get('/tmp/out.webp')?.toString('utf8')).toBe('hello world');

    expect(await h.run(['ops', 'summary', '--json'])).toBe(1);
    expect(JSON.parse(h.stderr)).toMatchObject({ status: 403, error: 'FORBIDDEN' });
  });

  it('validates Phoenix prompt payload builder inputs', () => {
    expect(() => buildPhoenixPromptVersionData({})).toThrow(/Provide at least one message/);
    const built = buildPhoenixPromptVersionData({
      system: 'sys',
      modelProvider: 'ANTHROPIC',
      modelName: 'claude-3-7-sonnet',
    });
    expect(built['model_provider']).toBe('ANTHROPIC');
    expect(built['invocation_parameters']).toEqual({ type: 'anthropic', anthropic: {} });
  });
});

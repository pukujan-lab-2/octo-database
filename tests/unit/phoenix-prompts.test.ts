/**
 * Workspace-isolated Phoenix Prompts security, versioning, and tag tests.
 *
 * Verifies that two workspaces sharing one Phoenix instance get completely
 * separate prompt buckets (`ws_<hex>__<name>`), cannot spoof each other's
 * bucket prefixes, cannot access each other's global Relay prompt IDs or
 * prompt_version IDs, and support the full version + tag lifecycle.
 */

import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  authenticated: true as boolean,
  member: true as boolean,
  scopes: ['read', 'write', 'delete'] as string[],
  keyWorkspace: null as string | null,
  registry: new Set<string>(),
}));

vi.mock('../../src/server/auth-context', () => ({
  authenticateRequest: vi.fn(async () =>
    state.authenticated ? { principal: { id: 'p1', isPlatformOwner: false }, scopes: state.scopes } : null
  ),
  requireScope: vi.fn((auth: { scopes: string[] }, scope: string) => auth.scopes.includes(scope)),
  scopeDenied: vi.fn((res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }, scope: string) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `FORBIDDEN: missing scope ${scope}` }));
  }),
  keyWorkspaceMatches: vi.fn((_auth: unknown, id: string) => state.keyWorkspace === null || state.keyWorkspace === id),
}));

vi.mock('../../src/server/db', () => ({
  dbGetWorkspaceMembership: vi.fn(async () => (state.member ? { role: 'admin' } : null)),
  dbGetWorkspaceById: vi.fn(async (id: string) => ({ id, slug: id === WS_A ? 'ws-a' : 'ws-b' })),
  dbRecordPhoenixResources: vi.fn(async (ws: string, rows: Array<{ kind: string; id: string }>) => {
    for (const row of rows) state.registry.add(`${ws}|${row.kind}|${row.id}`);
  }),
  dbDeletePhoenixResource: vi.fn(async (ws: string, kind: string, id: string) => {
    state.registry.delete(`${ws}|${kind}|${id}`);
  }),
  dbPhoenixResourceOwned: vi.fn(async (ws: string, kind: string, id: string) => state.registry.has(`${ws}|${kind}|${id}`)),
}));

import {
  handlePhoenixPromptRoutes,
  isValidLocalPromptName,
  workspacePromptPrefix,
} from '../../src/routes/phoenix-prompts';

const fetchMock = vi.fn();

function call(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = Object.assign(Readable.from(payload), {
    method,
    url: path,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
  }) as never;
  const out = { status: 0, body: '', headers: {} as Record<string, string> };
  const res = {
    writeHead: (status: number, head?: Record<string, string>) => {
      out.status = status;
      out.headers = head ?? {};
    },
    end: (text?: string) => {
      out.body = text ?? '';
    },
  } as never;
  return handlePhoenixPromptRoutes(req, res, new URL(`http://octo.test${path}`)).then((handled) => ({
    handled,
    ...out,
    json: () => (out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {}),
  }));
}

const base = (ws: string) => `/api/workspaces/${ws}/otel/v1`;
const reply = (value: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(value), { status });

const SAMPLE_VERSION = {
  model_provider: 'OPENAI',
  model_name: 'gpt-4o-mini',
  template_type: 'CHAT',
  template_format: 'MUSTACHE',
  template: { type: 'chat', messages: [{ role: 'system', content: 'Be helpful.' }] },
  invocation_parameters: { type: 'openai', openai: {} },
};

describe('workspace-isolated Phoenix Prompts routes', () => {
  beforeEach(() => {
    state.authenticated = true;
    state.member = true;
    state.scopes = ['read', 'write', 'delete'];
    state.keyWorkspace = null;
    state.registry.clear();
    process.env['OCTO_PHOENIX_URL'] = 'http://phoenix.test';
    process.env['OCTO_PHOENIX_SECRET'] = 'phoenix-secret';
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(reply({ data: {} }));
    vi.stubGlobal('fetch', fetchMock);
  });

  describe('naming helpers & access control', () => {
    it('generates Phoenix-valid lowercase identifier prefixes and blocks spoofed prefixes', () => {
      const prefixA = workspacePromptPrefix(WS_A);
      const prefixB = workspacePromptPrefix(WS_B);
      expect(prefixA).toBe('ws_11111111111141118111111111111111__');
      expect(prefixA).not.toBe(prefixB);
      expect(isValidLocalPromptName('rag-answer')).toBe(true);
      expect(isValidLocalPromptName('supply_chain_v2')).toBe(true);
      expect(isValidLocalPromptName('BadCaps')).toBe(false);
      expect(isValidLocalPromptName('has/slash')).toBe(false);
      expect(isValidLocalPromptName(`${prefixB}stolen`)).toBe(false);
    });

    it('enforces authentication, scopes, membership, and workspace key binding before touching Phoenix', async () => {
      state.authenticated = false;
      expect((await call(`${base(WS_A)}/prompts`)).status).toBe(401);

      state.authenticated = true;
      state.scopes = ['read'];
      expect((await call(`${base(WS_A)}/prompts`, 'POST', { prompt: { name: 'a' }, version: SAMPLE_VERSION })).status).toBe(403);
      expect((await call(`${base(WS_A)}/prompts/a`, 'DELETE')).status).toBe(403);

      state.scopes = ['read', 'write', 'delete'];
      state.member = false;
      expect((await call(`${base(WS_A)}/prompts`)).status).toBe(403);

      state.member = true;
      state.keyWorkspace = WS_B;
      expect((await call(`${base(WS_A)}/prompts`)).status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('strict per-workspace prompt bucket isolation', () => {
    it('isolates identically named prompts across workspaces and filters list responses strictly', async () => {
      const prefixA = workspacePromptPrefix(WS_A);
      const prefixB = workspacePromptPrefix(WS_B);

      fetchMock.mockResolvedValueOnce(reply({ data: { id: 'UHJvbXB0VmVyc2lvbjox' } }));
      const createA = await call(`${base(WS_A)}/prompts`, 'POST', {
        prompt: { name: 'rag-answer', description: 'Workspace A prompt' },
        version: SAMPLE_VERSION,
      });
      expect(createA.status).toBe(200);
      const sentBodyA = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(sentBodyA.prompt.name).toBe(`${prefixA}rag-answer`);
      expect(state.registry.has(`${WS_A}|prompt_version|UHJvbXB0VmVyc2lvbjox`)).toBe(true);

      fetchMock.mockResolvedValueOnce(
        reply({
          data: [
            { id: 'UHJvbXB0OjE=', name: `${prefixA}rag-answer`, description: 'A only' },
            { id: 'UHJvbXB0OjI=', name: `${prefixB}rag-answer`, description: 'B secret' },
            { id: 'UHJvbXB0OjM=', name: 'global-admin-prompt', description: 'Admin global' },
          ],
          next_cursor: null,
        })
      );
      const listed = await call(`${base(WS_A)}/prompts`);
      expect(listed.status).toBe(200);
      const rows = listed.json()['data'] as Array<{ id: string; name: string }>;
      expect(rows).toEqual([{ id: 'UHJvbXB0OjE=', name: 'rag-answer', description: 'A only' }]);
      expect(state.registry.has(`${WS_A}|prompt|UHJvbXB0OjE=`)).toBe(true);
      expect(state.registry.has(`${WS_A}|prompt|UHJvbXB0OjI=`)).toBe(false);
    });

    it('blocks direct bucket prefix spoofing, unowned global Relay IDs, cross-workspace cloning, and foreign prompt_version IDs', async () => {
      const prefixB = workspacePromptPrefix(WS_B);
      state.registry.add(`${WS_B}|prompt|UHJvbXB0OjI=`);
      state.registry.add(`${WS_B}|prompt_version|UHJvbXB0VmVyc2lvbjoy`);

      // Cannot address Workspace B's prefixed name directly
      expect((await call(`${base(WS_A)}/prompts/${prefixB}rag-answer/latest`)).status).toBe(404);
      // Cannot create with Workspace B's prefix
      expect(
        (
          await call(`${base(WS_A)}/prompts`, 'POST', {
            prompt: { name: `${prefixB}rag-answer` },
            version: SAMPLE_VERSION,
          })
        ).status
      ).toBe(400);
      // Cannot clone Workspace B's prompt via source_prompt_id
      expect(
        (
          await call(`${base(WS_A)}/prompts`, 'POST', {
            prompt: { name: 'clone-attempt', source_prompt_id: 'UHJvbXB0OjI=' },
            version: SAMPLE_VERSION,
          })
        ).status
      ).toBe(404);
      // Cannot read, patch, or delete Workspace B's global Relay prompt ID
      expect((await call(`${base(WS_A)}/prompts/UHJvbXB0OjI=/latest`)).status).toBe(404);
      expect((await call(`${base(WS_A)}/prompts/UHJvbXB0OjI=`, 'PATCH', { description: 'pwn' })).status).toBe(404);
      expect((await call(`${base(WS_A)}/prompts/UHJvbXB0OjI=`, 'DELETE')).status).toBe(404);
      // Cannot read, tag, or untag Workspace B's prompt_version ID
      expect((await call(`${base(WS_A)}/prompt_versions/UHJvbXB0VmVyc2lvbjoy`)).status).toBe(404);
      expect((await call(`${base(WS_A)}/prompt_versions/UHJvbXB0VmVyc2lvbjoy/tags`)).status).toBe(404);
      expect((await call(`${base(WS_A)}/prompt_versions/UHJvbXB0VmVyc2lvbjoy/tags`, 'POST', { name: 'production' })).status).toBe(404);
      expect((await call(`${base(WS_A)}/prompt_versions/UHJvbXB0VmVyc2lvbjoy/tags/production`, 'DELETE')).status).toBe(404);
      // Cannot rename a prompt out of its workspace bucket via PATCH
      expect((await call(`${base(WS_A)}/prompts/rag-answer`, 'PATCH', { name: `${prefixB}hijack` })).status).toBe(400);

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('versioning, tags, patch, and delete lifecycle', () => {
    it('supports creating versions, listing versions, tagging, fetching by tag/latest/id, patching, and deleting', async () => {
      const prefixA = workspacePromptPrefix(WS_A);

      // Append a new version and record its ID
      fetchMock.mockResolvedValueOnce(reply({ data: { id: 'ver-a-2', model_name: 'gpt-4o' } }));
      const verRes = await call(`${base(WS_A)}/prompts/rag-answer/versions`, 'POST', { version: SAMPLE_VERSION });
      expect(verRes.status).toBe(200);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`http://phoenix.test/v1/prompts/${prefixA}rag-answer/versions`);
      expect(state.registry.has(`${WS_A}|prompt_version|ver-a-2`)).toBe(true);

      // Tag ver-a-2 as production
      fetchMock.mockResolvedValueOnce(reply(null, 204));
      const tagRes = await call(`${base(WS_A)}/prompt_versions/ver-a-2/tags`, 'POST', { name: 'production' });
      expect(tagRes.status).toBe(204);
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe('http://phoenix.test/v1/prompt_versions/ver-a-2/tags');

      // Fetch by tag
      fetchMock.mockResolvedValueOnce(reply({ data: { id: 'ver-a-2', model_name: 'gpt-4o' } }));
      const byTag = await call(`${base(WS_A)}/prompts/rag-answer/tags/production`);
      expect(byTag.status).toBe(200);
      expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
        `http://phoenix.test/v1/prompts/${prefixA}rag-answer/tags/production`
      );

      // Fetch specific owned version ID directly
      fetchMock.mockResolvedValueOnce(reply({ data: { id: 'ver-a-2' } }));
      const byId = await call(`${base(WS_A)}/prompt_versions/ver-a-2`);
      expect(byId.status).toBe(200);

      // Delete tag
      fetchMock.mockResolvedValueOnce(reply(null, 204));
      const delTag = await call(`${base(WS_A)}/prompt_versions/ver-a-2/tags/production`, 'DELETE');
      expect(delTag.status).toBe(204);

      // Patch description & verify prefix is stripped in response
      fetchMock.mockResolvedValueOnce(reply({ data: { id: 'UHJvbXB0OjE=', name: `${prefixA}rag-answer`, description: 'Updated' } }));
      const patched = await call(`${base(WS_A)}/prompts/rag-answer`, 'PATCH', { description: 'Updated' });
      expect(patched.status).toBe(200);
      expect((patched.json()['data'] as Record<string, unknown>)['name']).toBe('rag-answer');

      // Delete prompt
      fetchMock.mockResolvedValueOnce(reply(null, 204));
      const deleted = await call(`${base(WS_A)}/prompts/rag-answer`, 'DELETE');
      expect(deleted.status).toBe(204);
      expect(String(fetchMock.mock.calls[6]?.[0])).toBe(`http://phoenix.test/v1/prompts/${prefixA}rag-answer`);
    });

    it('handles unconfigured Phoenix (503) and unreachable upstream (502)', async () => {
      delete process.env['OCTO_PHOENIX_URL'];
      expect((await call(`${base(WS_A)}/prompts`)).status).toBe(503);

      process.env['OCTO_PHOENIX_URL'] = 'http://phoenix.test';
      fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      expect((await call(`${base(WS_A)}/prompts`)).status).toBe(502);
    });
  });
});

/**
 * Unit tests: the pinned workspace brief route (#107).
 *
 *   GET   /api/workspaces/:id            any member reads the workspace and its brief
 *   PATCH /api/workspaces/:id { brief }  an owner or admin sets or clears it, from a
 *                                        session or a write-scope key on that workspace
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  role: 'owner' as string | null,
  scopes: ['read', 'write', 'files'] as string[],
  apiKey: null as null | { name: string; workspaceId: string | null; role: string | null },
}));
const setBrief = vi.hoisted(() => vi.fn());
const recordActivity = vi.hoisted(() => vi.fn());

vi.mock('../../src/server/auth-context', async () => {
  const actual = await vi.importActual<typeof import('../../src/server/auth-context')>('../../src/server/auth-context');
  return {
    ...actual,
    authenticateRequest: vi.fn(async () => ({
      principal: { id: 'p1', email: 'owner@octo.test' },
      ...(state.apiKey
        ? { apiKey: { keyId: 'k1', prefix: 'octo_live_ws', isAccountWide: !state.apiKey.workspaceId, scopes: state.scopes, ...state.apiKey } }
        : {}),
    })),
    requireScope: vi.fn((_auth: unknown, scope: string) => state.scopes.includes(scope)),
  };
});
vi.mock('../../src/server/db', () => ({
  dbGetWorkspaceMembership: vi.fn(async () => (state.role ? { role: state.role } : null)),
  dbGetWorkspaceById: vi.fn(async () => ({ id: WS, slug: 'chatgpt', name: 'chatgpt', description: null, retentionDays: null })),
  dbGetWorkspaceBrief: vi.fn(async () => ({
    brief: 'Products: Octo, Owlswift.',
    briefUpdatedAt: '2026-11-29T10:00:00.000Z',
    briefUpdatedBy: { principalId: 'p1', email: 'owner@octo.test', keyName: null },
  })),
  dbSetWorkspaceBrief: setBrief,
  dbRecordActivity: recordActivity,
}));

import { handleWorkspacesRoutes } from '../../src/routes/workspaces';

function call(method: string, body?: unknown, workspaceId = WS) {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (status: number) => {
      out.status = status;
    },
    end: (text?: string) => {
      out.body = text ?? '';
    },
  } as never;
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method,
    headers: { 'content-type': 'application/json' },
    on(event: string, handler: (arg?: unknown) => void) {
      if (event === 'data') for (const chunk of chunks) handler(chunk);
      if (event === 'end') handler();
      return this;
    },
  } as never;
  return handleWorkspacesRoutes(req, res, new URL(`http://octo.test/api/workspaces/${workspaceId}`)).then(
    (handled) => ({ handled, ...out, json: out.body ? JSON.parse(out.body) : null })
  );
}

describe('workspace brief (#107)', () => {
  beforeEach(() => {
    state.role = 'owner';
    state.scopes = ['read', 'write', 'files'];
    state.apiKey = null;
    setBrief.mockReset();
    setBrief.mockImplementation(async (_ws: string, brief: string | null, principalId: string, keyName: string | null) => ({
      brief,
      briefUpdatedAt: '2026-11-29T11:00:00.000Z',
      briefUpdatedBy: { principalId, email: 'owner@octo.test', keyName },
    }));
    recordActivity.mockReset();
  });

  it('lets any member read the brief with who changed it last', async () => {
    state.role = 'member';
    const result = await call('GET');
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      id: WS,
      name: 'chatgpt',
      role: 'member',
      brief: 'Products: Octo, Owlswift.',
      briefUpdatedBy: { principalId: 'p1' },
    });
  });

  it("sets the brief from the owner's session and records who and when", async () => {
    const result = await call('PATCH', { brief: '  Products: Octo.  ' });
    expect(result.status).toBe(200);
    expect(setBrief).toHaveBeenCalledWith(WS, 'Products: Octo.', 'p1', null);
    expect(result.json).toMatchObject({
      workspaceId: WS,
      brief: 'Products: Octo.',
      briefUpdatedAt: '2026-11-29T11:00:00.000Z',
      briefUpdatedBy: { principalId: 'p1', keyName: null },
    });
    expect(recordActivity.mock.calls[0]?.[1]).toBe('workspace.brief_updated');
  });

  it("lets a write-scope key on this workspace set it, stamped with the key's name", async () => {
    state.apiKey = { name: 'chatgpt agent', workspaceId: WS, role: 'owner' };
    const result = await call('PATCH', { brief: 'Corrected.' });
    expect(result.status).toBe(200);
    expect(setBrief).toHaveBeenCalledWith(WS, 'Corrected.', 'p1', 'chatgpt agent');
  });

  it("refuses a key bound to another workspace, even the owner's", async () => {
    state.apiKey = { name: 'other room', workspaceId: OTHER, role: 'owner' };
    expect((await call('PATCH', { brief: 'x' })).status).toBe(403);
    expect((await call('GET')).status).toBe(403);
    expect(setBrief).not.toHaveBeenCalled();
  });

  it('refuses a read-only key, a plain member and a non-member', async () => {
    state.scopes = ['read'];
    expect((await call('PATCH', { brief: 'x' })).status).toBe(403);
    state.scopes = ['read', 'write'];
    state.role = 'member';
    expect((await call('PATCH', { brief: 'x' })).status).toBe(403);
    state.role = null;
    expect((await call('PATCH', { brief: 'x' })).status).toBe(403);
    expect(setBrief).not.toHaveBeenCalled();
  });

  it('clears the brief with null or an empty string', async () => {
    expect((await call('PATCH', { brief: null })).status).toBe(200);
    expect((await call('PATCH', { brief: '   ' })).status).toBe(200);
    expect(setBrief.mock.calls.map((args) => args[1])).toEqual([null, null]);
    expect(recordActivity.mock.calls[0]?.[2]).toBe('Room brief cleared');
  });

  it('caps the brief at 4,000 characters and rejects a non-string', async () => {
    expect((await call('PATCH', { brief: 'x'.repeat(4000) })).status).toBe(200);
    const long = await call('PATCH', { brief: 'x'.repeat(4001) });
    expect(long.status).toBe(400);
    expect(long.body).toContain('BRIEF_TOO_LONG');
    expect((await call('PATCH', { brief: 42 })).status).toBe(400);
    expect((await call('PATCH', {})).status).toBe(400);
    expect(setBrief).toHaveBeenCalledTimes(1);
  });

  it('leaves a path that is not a workspace id to the other route families', async () => {
    // GET /api/workspaces/shares is the shares family's route, later in ROUTES.
    expect((await call('GET', undefined, 'shares')).handled).toBe(false);
    expect((await call('PATCH', { brief: 'x' }, 'chatgpt')).handled).toBe(false);
  });
});

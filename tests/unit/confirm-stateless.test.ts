import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/server/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/db')>();
  return {
    ...actual,
    dbGetConfirmSecretHash: vi.fn(async () => null),
    dbGetMfa: vi.fn(async () => null),
    dbConsumeMfaRecoveryCode: vi.fn(async () => false),
    testDbConnection: vi.fn(async () => ({ connected: true, version: 'PostgreSQL 16' })),
  };
});

import {
  CONFIRM_WINDOW_MS,
  createInMemoryConfirmStore,
  hashConfirmCode,
  normalizeConfirmCode,
} from '../../src/auth/confirm-challenge';
import { handleHealthRoutes } from '../../src/routes/health';
import type { AuthContext } from '../../src/server/auth-context';
import {
  confirmGate,
  issueAccountConfirmChallenge,
  issueOAuthMemberConfirmChallenge,
  oauthMemberConfirmGate,
} from '../../src/server/confirm';
import { getRoutesForRole } from '../../src/server/index';
import { parseOctoRole, shouldRunSchedulers, shouldServeApi } from '../../src/server/role';

function makeResponseCapture(): {
  res: ServerResponse;
  status: () => number;
  body: () => Record<string, unknown>;
} {
  let statusCode = 0;
  let raw = '';
  const res = {
    writeHead: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    setHeader: vi.fn(),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk !== undefined) raw += String(chunk);
    }),
  } as unknown as ServerResponse;

  return {
    res,
    status: () => statusCode,
    body: () => (raw ? (JSON.parse(raw) as Record<string, unknown>) : {}),
  };
}

function makeHumanAuth(principalId: string): AuthContext {
  const nowIso = '2026-12-07T00:00:00.000Z';
  return {
    principal: {
      id: principalId,
      authUserId: `auth-${principalId}`,
      email: `${principalId}@example.com`,
      displayName: 'Human',
      avatarUrl: null,
      isGuest: false,
      isPlatformOwner: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

function makeOAuthAuth(principalId: string, workspaceId: string): AuthContext {
  const nowIso = '2026-12-07T00:00:00.000Z';
  return {
    principal: {
      id: principalId,
      authUserId: `auth-${principalId}`,
      email: `${principalId}@example.com`,
      displayName: 'OAuth User',
      avatarUrl: null,
      isGuest: false,
      isPlatformOwner: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    apiKey: {
      keyId: `oauth:${principalId}`,
      prefix: 'octo_oauth',
      name: 'web-app',
      workspaceId,
      role: 'admin',
      scopes: ['read', 'write', 'delete'],
      isAccountWide: false,
    },
  };
}

describe('stateless confirmation store (Slice M10A)', () => {
  it('stores only SHA-256 hashes of normalized codes (never plaintext)', async () => {
    const store = createInMemoryConfirmStore();
    const principalId = '11111111-1111-1111-1111-111111111111';
    const issued = await issueAccountConfirmChallenge(principalId, { store, now: 10_000 });

    expect(normalizeConfirmCode(`  ${issued.code.toLowerCase()}  `)).toBe(issued.code);
    expect(normalizeConfirmCode('   ')).toBeNull();
    expect(normalizeConfirmCode(12345)).toBeNull();

    const expectedHash = createHash('sha256').update(issued.code).digest('hex');
    expect(hashConfirmCode(`  ${issued.code.toLowerCase()} `)).toBe(expectedHash);

    expect(store.challenges).toHaveLength(1);
    expect(store.challenges[0]!.codeHash).toBe(expectedHash);
    expect(store.challenges[0]!.codeHash).not.toContain(issued.code);
    expect(store.challenges[0]!.scope).toBe('account');
    expect(store.challenges[0]!.workspaceId).toBeNull();
  });

  it('enforces atomic single-use consumption under concurrent double-consume races', async () => {
    const store = createInMemoryConfirmStore();
    const principalId = '22222222-2222-2222-2222-222222222222';
    const auth = makeHumanAuth(principalId);
    const now = 50_000;

    const issued = await issueAccountConfirmChallenge(principalId, { store, now });

    // Simulate two API replicas racing to consume the exact same challenge code.
    const r1 = makeResponseCapture();
    const r2 = makeResponseCapture();
    const [ok1, ok2] = await Promise.all([
      confirmGate(r1.res, auth, issued.code, { store, now }),
      confirmGate(r2.res, auth, issued.code.toLowerCase(), { store, now }),
    ]);

    expect([ok1, ok2].filter(Boolean)).toHaveLength(1);
    const loser = ok1 ? r2 : r1;
    expect(loser.status()).toBe(403);
    expect(String(loser.body()['error'])).toContain('CONFIRM_CODE_INVALID');
  });

  it('shares the 15-minute account confirm window across replicas and enforces expiry', async () => {
    const store = createInMemoryConfirmStore();
    const principalId = '33333333-3333-3333-3333-333333333333';
    const auth = makeHumanAuth(principalId);
    const t0 = 100_000;

    // Replica A issues and consumes the challenge.
    const issued = await issueAccountConfirmChallenge(principalId, { store, now: t0 });
    const passRes = makeResponseCapture();
    expect(await confirmGate(passRes.res, auth, ` ${issued.code.toLowerCase()} `, { store, now: t0 })).toBe(true);

    // Replica B (same shared store) allows code-free action inside the 15-minute window.
    const insideRes = makeResponseCapture();
    expect(
      await confirmGate(insideRes.res, auth, undefined, { store, now: t0 + CONFIRM_WINDOW_MS - 1_000 })
    ).toBe(true);

    // Explicit wrong code is still rejected even during an open window.
    const wrongRes = makeResponseCapture();
    expect(
      await confirmGate(wrongRes.res, auth, 'WRONG1', { store, now: t0 + 1_000 })
    ).toBe(false);
    expect(wrongRes.status()).toBe(403);

    // Exactly at t0 + 15m, the window has expired and a code-free call is refused.
    const expiredRes = makeResponseCapture();
    expect(
      await confirmGate(expiredRes.res, auth, undefined, { store, now: t0 + CONFIRM_WINDOW_MS })
    ).toBe(false);
    expect(expiredRes.status()).toBe(403);
  });

  it('keeps OAuth members challenges workspace-bound and never opens an account confirm window', async () => {
    const store = createInMemoryConfirmStore();
    const principalId = '44444444-4444-4444-4444-444444444444';
    const workspaceA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const workspaceB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const oauthAuth = makeOAuthAuth(principalId, workspaceA);
    const humanAuth = makeHumanAuth(principalId);
    const now = 200_000;

    const issued = await issueOAuthMemberConfirmChallenge(principalId, workspaceA, { store, now });

    // Cannot be redeemed against a different workspace.
    const wrongWsRes = makeResponseCapture();
    expect(
      await oauthMemberConfirmGate(wrongWsRes.res, oauthAuth, workspaceB, issued.code, undefined, { store, now })
    ).toBe(false);
    expect(wrongWsRes.status()).toBe(403);

    // Cannot be redeemed through the account-wide human confirmGate.
    const wrongScopeRes = makeResponseCapture();
    expect(await confirmGate(wrongScopeRes.res, humanAuth, issued.code, { store, now })).toBe(false);
    expect(wrongScopeRes.status()).toBe(403);

    // Succeeds once for the matching (principalId, workspaceA, 'members') scope.
    const okRes = makeResponseCapture();
    expect(
      await oauthMemberConfirmGate(okRes.res, oauthAuth, workspaceA, issued.code, undefined, { store, now })
    ).toBe(true);

    // Single-use: replaying the same code fails.
    const replayRes = makeResponseCapture();
    expect(
      await oauthMemberConfirmGate(replayRes.res, oauthAuth, workspaceA, issued.code, undefined, { store, now })
    ).toBe(false);
    expect(replayRes.status()).toBe(403);

    // Critically: passing OAuth members confirm MUST NEVER open an account-wide confirm window.
    expect(await store.isInWindow(principalId, new Date(now))).toBe(false);
    expect(store.windows.size).toBe(0);

    const noWindowRes = makeResponseCapture();
    expect(await confirmGate(noWindowRes.res, humanAuth, undefined, { store, now })).toBe(false);
    expect(noWindowRes.status()).toBe(403);
  });
});

describe('OCTO_ROLE parsing and dispatch (Slice M10A)', () => {
  const originalRole = process.env['OCTO_ROLE'];

  afterEach(() => {
    if (originalRole === undefined) {
      delete process.env['OCTO_ROLE'];
    } else {
      process.env['OCTO_ROLE'] = originalRole;
    }
  });

  it('defaults to all when unset or blank, and parses api/worker/all case-insensitively', () => {
    expect(parseOctoRole(undefined)).toBe('all');
    expect(parseOctoRole('')).toBe('all');
    expect(parseOctoRole('   ')).toBe('all');
    expect(parseOctoRole('api')).toBe('api');
    expect(parseOctoRole('  API  ')).toBe('api');
    expect(parseOctoRole('worker')).toBe('worker');
    expect(parseOctoRole('Worker')).toBe('worker');
    expect(parseOctoRole('all')).toBe('all');
    expect(parseOctoRole(' ALL ')).toBe('all');
  });

  it('fails fast with a clear error on invalid OCTO_ROLE values', () => {
    expect(() => parseOctoRole('banana')).toThrow(/Invalid OCTO_ROLE.*"banana".*"api".*"worker".*"all"/i);
    expect(() => parseOctoRole('api,worker')).toThrow(/Invalid OCTO_ROLE/);
    expect(() => parseOctoRole('scheduler')).toThrow(/Invalid OCTO_ROLE/);
  });

  it('maps each role to the right API and scheduler capabilities', () => {
    expect(shouldServeApi('all')).toBe(true);
    expect(shouldRunSchedulers('all')).toBe(true);

    expect(shouldServeApi('api')).toBe(true);
    expect(shouldRunSchedulers('api')).toBe(false);

    expect(shouldServeApi('worker')).toBe(false);
    expect(shouldRunSchedulers('worker')).toBe(true);

    expect(getRoutesForRole('worker')).toEqual([handleHealthRoutes]);
    expect(getRoutesForRole('api').length).toBeGreaterThan(1);
    expect(getRoutesForRole('all').length).toBe(getRoutesForRole('api').length);
  });

  it('reports role in GET /health JSON response', async () => {
    for (const expectedRole of ['all', 'api', 'worker'] as const) {
      process.env['OCTO_ROLE'] = expectedRole;
      const capture = makeResponseCapture();
      const handled = await handleHealthRoutes(
        { method: 'GET', url: '/health' } as IncomingMessage,
        capture.res,
        new URL('http://localhost:3001/health')
      );
      expect(handled).toBe(true);
      expect(capture.status()).toBe(200);
      expect(capture.body()['status']).toBe('ok');
      expect(capture.body()['role']).toBe(expectedRole);
    }
  });
});

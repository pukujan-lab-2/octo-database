import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ConsumedVaultGrant } from '../../src/server/db';

const mocks = vi.hoisted(() => ({
  consumeVaultGrant: vi.fn<() => Promise<ConsumedVaultGrant | null>>(async () => null),
  lookupVaultGrantStatus: vi.fn(async () => 'unknown' as 'expired' | 'tripped' | 'unknown'),
  listVaultItemsForGrant: vi.fn(async () => []),
  listVaultRoutesForCabinet: vi.fn(async () => []),
  consumeVaultLease: vi.fn(async () => null),
  consumeVaultLeaseByKey: vi.fn(async () => null),
  getVaultLeaseByKey: vi.fn(async () => null),
}));

vi.mock('../../src/server/db', async () => {
  const actual = await vi.importActual<typeof import('../../src/server/db')>('../../src/server/db');
  return {
    ...actual,
    dbConsumeVaultGrant: mocks.consumeVaultGrant,
    dbLookupVaultGrantStatus: mocks.lookupVaultGrantStatus,
    dbListVaultItemsForGrant: mocks.listVaultItemsForGrant,
    dbListVaultRoutesForCabinet: mocks.listVaultRoutesForCabinet,
    dbConsumeVaultLease: mocks.consumeVaultLease,
    dbConsumeVaultLeaseByKey: mocks.consumeVaultLeaseByKey,
    dbGetVaultLeaseByKey: mocks.getVaultLeaseByKey,
  };
});

import { handleVaultRoutes } from '../../src/routes/vault';
import { handleVaultRelayRoutes } from '../../src/routes/vault-relay';

let server: Server;
let origin = '';

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://octo.local');
    if (await handleVaultRelayRoutes(req, res, url)) return;
    if (await handleVaultRoutes(req, res, url)) return;
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  mocks.consumeVaultGrant.mockReset().mockResolvedValue(null);
  mocks.lookupVaultGrantStatus.mockReset().mockResolvedValue('unknown');
  mocks.listVaultItemsForGrant.mockReset().mockResolvedValue([]);
  mocks.listVaultRoutesForCabinet.mockReset().mockResolvedValue([]);
  mocks.consumeVaultLease.mockReset().mockResolvedValue(null);
  mocks.consumeVaultLeaseByKey.mockReset().mockResolvedValue(null);
  mocks.getVaultLeaseByKey.mockReset().mockResolvedValue(null);
});

describe('vault token diagnostics across /api/vault/open* and relay/lease endpoints', () => {
  it('flags truncated 18-char grant display prefixes as GRANT_PREFIX_ONLY', async () => {
    const res = await fetch(`${origin}/api/vault/open`, {
      headers: { authorization: 'Bearer octo_vault_5-NrxVg' },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('GRANT_PREFIX_ONLY');
    expect(mocks.consumeVaultGrant).not.toHaveBeenCalled();
  });

  it('distinguishes GRANT_EXPIRED from GRANT_UNKNOWN on full-length grants', async () => {
    const fullGrant = 'octo_vault_' + 'a'.repeat(43);

    mocks.lookupVaultGrantStatus.mockResolvedValueOnce('expired');
    const expiredRes = await fetch(`${origin}/api/vault/open`, {
      headers: { authorization: `Bearer ${fullGrant}` },
    });
    expect(expiredRes.status).toBe(401);
    expect(((await expiredRes.json()) as { error: string }).error).toContain('GRANT_EXPIRED');

    mocks.lookupVaultGrantStatus.mockResolvedValueOnce('unknown');
    const unknownRes = await fetch(`${origin}/api/vault/open`, {
      headers: { authorization: `Bearer ${fullGrant}` },
    });
    expect(unknownRes.status).toBe(401);
    expect(((await unknownRes.json()) as { error: string }).error).toContain('GRANT_UNKNOWN');
  });

  it('flags octo_tmp_ and octo_live_ tokens sent to /api/vault/open as WRONG_TOKEN_KIND', async () => {
    const tmpRes = await fetch(`${origin}/api/vault/open`, {
      headers: { authorization: `Bearer octo_tmp_${'b'.repeat(43)}` },
    });
    expect(tmpRes.status).toBe(401);
    expect(((await tmpRes.json()) as { error: string }).error).toContain('WRONG_TOKEN_KIND');

    const liveRes = await fetch(`${origin}/api/vault/open`, {
      headers: { authorization: `Bearer octo_live_${'c'.repeat(43)}` },
    });
    expect(liveRes.status).toBe(401);
    expect(((await liveRes.json()) as { error: string }).error).toContain('WRONG_TOKEN_KIND');
  });

  it('accepts quoted or lowercase bearer tokens and includes howToUse in /api/vault/open', async () => {
    mocks.consumeVaultGrant.mockResolvedValueOnce({
      grantId: '00000000-0000-0000-0000-000000000001',
      principalId: '00000000-0000-0000-0000-000000000002',
      workspaceId: null,
      prefix: 'octo_vault_aaaaaaa',
      grantName: 'agent-test',
      decoy: false,
      expiresAt: '2026-12-20T00:00:00.000Z',
      trippedAt: null,
    });
    const fullGrant = 'octo_vault_' + 'a'.repeat(43);
    const res = await fetch(`${origin}/api/vault/open`, {
      headers: { authorization: `bearer "${fullGrant}"` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; howToUse?: { step1: string; step2: string } };
    expect(body.items).toEqual([]);
    expect(body.howToUse?.step1).toContain('/api/vault/open/lease');
    expect(body.howToUse?.step2).toContain('/api/vault/proxy');
  });

  it('flags octo_vault_ and octo_live_ tokens sent to /api/vault/proxy and /api/vault/lease/info as WRONG_TOKEN_KIND', async () => {
    const proxyGrantRes = await fetch(`${origin}/api/vault/proxy`, {
      method: 'POST',
      headers: { authorization: `Bearer octo_vault_${'a'.repeat(43)}` },
    });
    expect(proxyGrantRes.status).toBe(401);
    expect(((await proxyGrantRes.json()) as { error: string }).error).toContain('WRONG_TOKEN_KIND');

    const infoGrantRes = await fetch(`${origin}/api/vault/lease/info`, {
      headers: { authorization: `Bearer octo_live_${'d'.repeat(43)}` },
    });
    expect(infoGrantRes.status).toBe(401);
    expect(((await infoGrantRes.json()) as { error: string }).error).toContain('WRONG_TOKEN_KIND');
  });

  it('flags truncated octo_tmp_ display prefix as WORKING_KEY_PREFIX_ONLY on /api/vault/proxy', async () => {
    const res = await fetch(`${origin}/api/vault/proxy`, {
      method: 'POST',
      headers: { authorization: 'Bearer octo_tmp_1234567' },
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toContain('WORKING_KEY_PREFIX_ONLY');
    expect(mocks.consumeVaultLeaseByKey).not.toHaveBeenCalled();
  });
});

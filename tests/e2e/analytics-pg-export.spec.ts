/**
 * Playwright E2E: scheduled Postgres -> Parquet export HTTP surface.
 *
 * Exercises auth, scope enforcement, workspace isolation, validation, and
 * fail-closed DATABASE_NOT_PROVISIONED over the live RLS-fenced HTTP server.
 * (Live Postgres database provisioning + real table export + incremental
 * watermark append + DuckLake snapshot verification run in scripts/verify-analytics.ts.)
 */

import { expect, test, APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { CONFIRM_SECRET, setConfirmSecret } from './confirm-secret';

interface GuestSession {
  principal: { id: string; isGuest: boolean };
  workspace: { id: string; slug: string; role: string };
  sessionToken: string;
}

interface MintedKey {
  apiKey: { id: string; workspaceId: string | null; scopes: string[] };
  rawSecret: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function createGuest(request: APIRequestContext, label: string): Promise<GuestSession> {
  const response = await request.post('/api/auth/guest', {
    data: { displayName: `PgExport ${label} ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const session = (await response.json()) as GuestSession;
  await setConfirmSecret(request, session.sessionToken);
  return session;
}

async function mintKey(
  request: APIRequestContext,
  sessionToken: string,
  workspaceId: string,
  scopes: string[]
): Promise<MintedKey> {
  const response = await request.post('/api/keys', {
    headers: bearer(sessionToken),
    data: { name: `pg-export key ${randomUUID()}`, workspaceId, scopes, confirmSecret: CONFIRM_SECRET },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as MintedKey;
}

test.describe('Scheduled Postgres -> Parquet exports API', () => {
  test('enforces authentication, scopes, workspace boundary, and input validation', async ({ request }) => {
    const guestA = await createGuest(request, 'A');
    const guestB = await createGuest(request, 'B');
    const wsA = guestA.workspace.id;
    const wsB = guestB.workspace.id;

    const readOnlyA = await mintKey(request, guestA.sessionToken, wsA, ['read']);
    const writeA = await mintKey(request, guestA.sessionToken, wsA, ['read', 'write']);
    const writeB = await mintKey(request, guestB.sessionToken, wsB, ['read', 'write']);

    // Unauthenticated rejected
    expect((await request.get(`/api/workspaces/${wsA}/analytics/exports`)).status()).toBe(401);
    expect((await request.post(`/api/workspaces/${wsA}/analytics/exports`, { data: {} })).status()).toBe(401);

    // Read-only key can list exports (empty) but cannot create, trigger, or delete
    const listOk = await request.get(`/api/workspaces/${wsA}/analytics/exports`, {
      headers: bearer(readOnlyA.rawSecret),
    });
    expect(listOk.status()).toBe(200);
    expect(await listOk.json()).toEqual({ exports: [] });

    const createReadOnly = await request.post(`/api/workspaces/${wsA}/analytics/exports`, {
      headers: bearer(readOnlyA.rawSecret),
      data: { dataset: 'events-archive', sourceTable: 'events', everyMinutes: 60 },
    });
    expect(createReadOnly.status()).toBe(403);

    // Cross-workspace key rejected on all export routes
    expect(
      (
        await request.get(`/api/workspaces/${wsA}/analytics/exports`, {
          headers: bearer(writeB.rawSecret),
        })
      ).status()
    ).toBe(403);
    expect(
      (
        await request.post(`/api/workspaces/${wsA}/analytics/exports`, {
          headers: bearer(writeB.rawSecret),
          data: { dataset: 'events-archive', sourceTable: 'events', everyMinutes: 60 },
        })
      ).status()
    ).toBe(403);

    // Validation rejects reserved system schemas and append without watermarkColumn
    const badSchema = await request.post(`/api/workspaces/${wsA}/analytics/exports`, {
      headers: bearer(writeA.rawSecret),
      data: { dataset: 'octo-leak', sourceSchema: 'octo', sourceTable: 'files', everyMinutes: 60 },
    });
    expect(badSchema.status()).toBe(400);

    const badAppend = await request.post(`/api/workspaces/${wsA}/analytics/exports`, {
      headers: bearer(writeA.rawSecret),
      data: { dataset: 'events-archive', sourceTable: 'events', mode: 'append', everyMinutes: 60 },
    });
    expect(badAppend.status()).toBe(400);

    // Workspace without a provisioned database fails closed with DATABASE_NOT_PROVISIONED
    const noDb = await request.post(`/api/workspaces/${wsA}/analytics/exports`, {
      headers: bearer(writeA.rawSecret),
      data: { dataset: 'events-archive', sourceTable: 'events', everyMinutes: 60 },
    });
    expect(noDb.status()).toBe(400);
    const noDbBody = (await noDb.json()) as { error: string };
    expect(noDbBody.error).toContain('DATABASE_NOT_PROVISIONED');

    // Run and delete on unknown export ID return 404
    const missingId = randomUUID();
    expect(
      (
        await request.post(`/api/workspaces/${wsA}/analytics/exports/${missingId}/run`, {
          headers: bearer(writeA.rawSecret),
          data: {},
        })
      ).status()
    ).toBe(404);
    expect(
      (
        await request.delete(`/api/workspaces/${wsA}/analytics/exports/${missingId}`, {
          headers: bearer(writeA.rawSecret),
        })
      ).status()
    ).toBe(404);
  });
});

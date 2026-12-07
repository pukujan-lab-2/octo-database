/**
 * Playwright E2E: Slice M7 — Unified file_variants + Opt-In Media Transcoding & Optimization.
 *
 * Verifies:
 * - OFF by default: uploading video/mp4 enqueues 0 transcode jobs, and POST /api/files/:id/transcode
 *   returns 503 VIDEO_TRANSCODE_DISABLED.
 * - Strict profile/variant allowlisting: unknown or shell-injected profile/variant returns 400 INVALID_VARIANT.
 * - Incompatible MIME type returns 400 UNSUPPORTED_MEDIA_TYPE.
 * - Cross-workspace isolation on GET /api/files/:id/variants and POST /api/files/:id/transcode.
 */

import { expect, test, APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { CONFIRM_SECRET, setConfirmSecret } from './confirm-secret';

interface GuestSession {
  principal: { id: string };
  workspace: { id: string };
  sessionToken: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function createGuest(request: APIRequestContext, label: string): Promise<GuestSession> {
  const response = await request.post('/api/auth/guest', {
    data: { displayName: `M7 ${label} ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const session = (await response.json()) as GuestSession;
  await setConfirmSecret(request, session.sessionToken);
  return session;
}

async function mintKey(
  request: APIRequestContext,
  guest: GuestSession,
  scopes: string[]
): Promise<string> {
  const response = await request.post('/api/keys', {
    headers: bearer(guest.sessionToken),
    data: {
      name: `m7-${randomUUID()}`,
      workspaceId: guest.workspace.id,
      scopes,
      confirmSecret: CONFIRM_SECRET,
    },
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { rawSecret: string };
  return body.rawSecret;
}

test.describe('File variants & opt-in media transcoding (Slice M7)', () => {
  test('is OFF by default: video upload enqueues 0 transcode jobs and /transcode returns 503', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'off-by-default');

    // Minimal synthetic MP4 header bytes
    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
    const uploadRes = await request.post('/api/files/upload', {
      headers: bearer(alice.sessionToken),
      data: {
        workspaceId: alice.workspace.id,
        name: 'clip.mp4',
        mimeType: 'video/mp4',
        data: fakeMp4.toString('base64'),
        dataEncoding: 'base64',
      },
    });
    expect(uploadRes.status()).toBe(201);
    const uploaded = (await uploadRes.json()) as { id: string };

    // Confirm 0 media_transcode jobs were auto-enqueued on upload
    const jobsRes = await request.get(`/api/jobs?workspaceId=${alice.workspace.id}`, {
      headers: bearer(alice.sessionToken),
    });
    expect(jobsRes.status()).toBe(200);
    const jobs = (await jobsRes.json()) as Array<{ jobType?: string; job_type?: string }>;
    const transcodeJobs = jobs.filter(
      (j) => (j.jobType ?? j.job_type) === 'media_transcode'
    );
    expect(transcodeJobs).toHaveLength(0);

    // Explicit opt-in transcode returns 503 VIDEO_TRANSCODE_DISABLED when disabled
    const transcodeRes = await request.post(`/api/files/${uploaded.id}/transcode`, {
      headers: bearer(alice.sessionToken),
      data: { workspaceId: alice.workspace.id, profile: 'web_1080p' },
    });
    expect(transcodeRes.status()).toBe(503);
    const transcodeBody = (await transcodeRes.json()) as { error: string };
    expect(transcodeBody.error).toContain('VIDEO_TRANSCODE_DISABLED');

    // Variants list starts empty
    const variantsRes = await request.get(
      `/api/files/${uploaded.id}/variants?workspaceId=${alice.workspace.id}`,
      { headers: bearer(alice.sessionToken) }
    );
    expect(variantsRes.status()).toBe(200);
    const variantsBody = (await variantsRes.json()) as {
      fileId: string;
      workspaceId: string;
      variants: unknown[];
    };
    expect(variantsBody.fileId).toBe(uploaded.id);
    expect(variantsBody.workspaceId).toBe(alice.workspace.id);
    expect(variantsBody.variants).toEqual([]);

    // Requesting a valid but absent variant on /api/files/content returns 404 VARIANT_NOT_FOUND
    const missingVariantRes = await request.get(
      `/api/files/content?workspaceId=${alice.workspace.id}&fileId=${uploaded.id}&variant=web_1080p`,
      { headers: bearer(alice.sessionToken) }
    );
    expect(missingVariantRes.status()).toBe(404);
    expect(((await missingVariantRes.json()) as { error: string }).error).toContain(
      'VARIANT_NOT_FOUND'
    );
  });

  test('rejects invalid/injected profile & variant names with 400 and mismatched MIME with 400', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'validation');

    const uploadRes = await request.post('/api/files/upload', {
      headers: bearer(alice.sessionToken),
      data: {
        workspaceId: alice.workspace.id,
        name: 'notes.txt',
        mimeType: 'text/plain',
        data: 'plain text content',
        dataEncoding: 'utf8',
      },
    });
    expect(uploadRes.status()).toBe(201);
    const uploaded = (await uploadRes.json()) as { id: string };

    // Shell injection / unknown profile on POST /api/files/:id/transcode -> 400 INVALID_VARIANT
    const badProfileRes = await request.post(`/api/files/${uploaded.id}/transcode`, {
      headers: bearer(alice.sessionToken),
      data: { workspaceId: alice.workspace.id, profile: 'web_1080p; rm -rf /' },
    });
    expect(badProfileRes.status()).toBe(400);
    expect(((await badProfileRes.json()) as { error: string }).error).toContain('INVALID_VARIANT');

    // Invalid variant query param on GET /api/files/content -> 400 INVALID_VARIANT
    const badVariantContentRes = await request.get(
      `/api/files/content?workspaceId=${alice.workspace.id}&fileId=${uploaded.id}&variant=../../etc/passwd`,
      { headers: bearer(alice.sessionToken) }
    );
    expect(badVariantContentRes.status()).toBe(400);
    expect(((await badVariantContentRes.json()) as { error: string }).error).toContain(
      'INVALID_VARIANT'
    );

    // Non-video file with valid video profile -> 400 UNSUPPORTED_MEDIA_TYPE
    const wrongMimeRes = await request.post(`/api/files/${uploaded.id}/transcode`, {
      headers: bearer(alice.sessionToken),
      data: { workspaceId: alice.workspace.id, profile: 'web_1080p' },
    });
    expect(wrongMimeRes.status()).toBe(400);
    expect(((await wrongMimeRes.json()) as { error: string }).error).toContain(
      'UNSUPPORTED_MEDIA_TYPE'
    );
  });

  test('enforces auth, scope, and cross-workspace isolation on /variants and /transcode', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'iso-alice');
    const bob = await createGuest(request, 'iso-bob');
    const aliceReadKey = await mintKey(request, alice, ['read']);
    const bobWriteKey = await mintKey(request, bob, ['read', 'write', 'files']);

    const uploadRes = await request.post('/api/files/upload', {
      headers: bearer(alice.sessionToken),
      data: {
        workspaceId: alice.workspace.id,
        name: 'private.mp4',
        mimeType: 'video/mp4',
        data: Buffer.from('00000018667479706d703432', 'hex').toString('base64'),
        dataEncoding: 'base64',
      },
    });
    expect(uploadRes.status()).toBe(201);
    const aliceFile = (await uploadRes.json()) as { id: string };

    // Unauthenticated -> 401
    expect(
      (
        await request.get(
          `/api/files/${aliceFile.id}/variants?workspaceId=${alice.workspace.id}`
        )
      ).status()
    ).toBe(401);
    expect(
      (
        await request.post(`/api/files/${aliceFile.id}/transcode`, {
          data: { workspaceId: alice.workspace.id, profile: 'web_1080p' },
        })
      ).status()
    ).toBe(401);

    // Read-only key: allowed on /variants (200), refused on /transcode (403)
    expect(
      (
        await request.get(
          `/api/files/${aliceFile.id}/variants?workspaceId=${alice.workspace.id}`,
          { headers: bearer(aliceReadKey) }
        )
      ).status()
    ).toBe(200);
    expect(
      (
        await request.post(`/api/files/${aliceFile.id}/transcode`, {
          headers: bearer(aliceReadKey),
          data: { workspaceId: alice.workspace.id, profile: 'web_1080p' },
        })
      ).status()
    ).toBe(403);

    // Bob's key & session against Alice's workspace -> 403
    for (const token of [bobWriteKey, bob.sessionToken]) {
      expect(
        (
          await request.get(
            `/api/files/${aliceFile.id}/variants?workspaceId=${alice.workspace.id}`,
            { headers: bearer(token) }
          )
        ).status()
      ).toBe(403);
      expect(
        (
          await request.post(`/api/files/${aliceFile.id}/transcode`, {
            headers: bearer(token),
            data: { workspaceId: alice.workspace.id, profile: 'web_1080p' },
          })
        ).status()
      ).toBe(403);
    }

    // Bob passing Alice's fileId with Bob's own workspaceId -> 404 FILE_NOT_FOUND (zero leak)
    expect(
      (
        await request.get(
          `/api/files/${aliceFile.id}/variants?workspaceId=${bob.workspace.id}`,
          { headers: bearer(bob.sessionToken) }
        )
      ).status()
    ).toBe(404);
    expect(
      (
        await request.post(`/api/files/${aliceFile.id}/transcode`, {
          headers: bearer(bob.sessionToken),
          data: { workspaceId: bob.workspace.id, profile: 'web_1080p' },
        })
      ).status()
    ).toBe(404);
  });
});

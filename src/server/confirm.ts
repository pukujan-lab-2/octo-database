/**
 * The human confirmation gate for destructive commands, including the optional
 * MFA step-up.
 *
 * Challenges (stored as SHA-256 hashes) and 15-minute account confirm windows
 * are persisted in Postgres (`octo.confirm_challenges` and `octo.confirm_windows`)
 * via `queryService` so multiple `octo-api` replicas share confirm state and
 * survive restarts.
 */

import { hashApiKeySecret } from '../api/keys';
import {
  CONFIRM_CHALLENGE_TTL_MS,
  CONFIRM_WINDOW_MS,
  ConfirmStore,
  generateConfirmCode,
  hashConfirmCode,
  normalizeConfirmCode,
} from '../auth/confirm-challenge';
import { decryptSecret, hashRecoveryCode, verifyTotpCode } from '../lib/mfa';
import { AuthContext } from './auth-context';
import {
  dbConsumeConfirmChallenge,
  dbConsumeMfaRecoveryCode,
  dbGetConfirmSecretHash,
  dbGetMfa,
  dbHasActiveConfirmChallenge,
  dbIsInConfirmWindow,
  dbIssueConfirmChallenge,
  dbOpenConfirmWindow,
  MfaRecord,
} from './db';
import { sendJson } from './http';
import { ServerResponse } from 'http';

export const postgresConfirmStore: ConfirmStore = {
  issueChallenge: ({ principalId, scope, workspaceId, codeHash, expiresAt }) =>
    dbIssueConfirmChallenge(principalId, scope, workspaceId, codeHash, expiresAt),
  hasActiveChallenge: ({ principalId, scope, workspaceId }) =>
    dbHasActiveConfirmChallenge(principalId, scope, workspaceId),
  consumeChallenge: ({ principalId, scope, workspaceId, codeHash }) =>
    dbConsumeConfirmChallenge(principalId, scope, workspaceId, codeHash),
  openWindow: (principalId, expiresAt) => dbOpenConfirmWindow(principalId, expiresAt),
  isInWindow: (principalId) => dbIsInConfirmWindow(principalId),
};

let activeConfirmStore: ConfirmStore = postgresConfirmStore;

/** Overrides the confirm store (intended for unit tests running without Postgres). */
export function setConfirmStore(store: ConfirmStore): void {
  activeConfirmStore = store;
}

/** Restores the default Postgres-backed confirm store. */
export function resetConfirmStore(): void {
  activeConfirmStore = postgresConfirmStore;
}

/** Issues a single-use account-scoped confirmation code persisted as a SHA-256 hash. */
export async function issueAccountConfirmChallenge(
  principalId: string,
  options: { store?: ConfirmStore; now?: number } = {}
): Promise<{ code: string; expiresAt: string }> {
  const store = options.store ?? activeConfirmStore;
  const now = options.now ?? Date.now();
  const code = generateConfirmCode();
  const expiresAt = new Date(now + CONFIRM_CHALLENGE_TTL_MS);
  await store.issueChallenge({
    principalId,
    scope: 'account',
    workspaceId: null,
    codeHash: hashConfirmCode(code),
    expiresAt,
  });
  return { code, expiresAt: expiresAt.toISOString() };
}

/**
 * Issues a single-use workspace-scoped confirmation code for OAuth member routes.
 * Strictly bound to `(principalId, workspaceId, scope = 'members')` and never
 * opens an account-wide confirm window.
 */
export async function issueOAuthMemberConfirmChallenge(
  principalId: string,
  workspaceId: string,
  options: { store?: ConfirmStore; now?: number } = {}
): Promise<{ code: string; expiresAt: string }> {
  const store = options.store ?? activeConfirmStore;
  const now = options.now ?? Date.now();
  const code = generateConfirmCode();
  const expiresAt = new Date(now + CONFIRM_CHALLENGE_TTL_MS);
  await store.issueChallenge({
    principalId,
    scope: 'members',
    workspaceId,
    codeHash: hashConfirmCode(code),
    expiresAt,
  });
  return { code, expiresAt: expiresAt.toISOString() };
}

/**
 * The human confirmation gate for destructive commands. It is satisfied only when
 * both hold: the caller is a human session (no API key), and the supplied value
 * is the one-time code just shown to that person (or, for existing API clients,
 * the stored confirmation secret). An API-key caller can never satisfy it,
 * whatever its scopes -- that is the structural answer to "can a blind agent
 * delete a workspace".
 *
 * When `options.requireMfa` is set and the principal has confirmed MFA, a valid
 * TOTP code (or a one-time recovery code) is additionally required. A used
 * recovery code is consumed. Principals without MFA enrolled are unaffected.
 *
 * An account that never set a secret is gated by the one-time code alone; when
 * no live code exists (for example it expired) a fresh one is issued instead of
 * demanding setup the person did not ask for. Returns true when the request may
 * proceed, having already written the refusal response otherwise.
 *
 * Passing the full gate opens a fifteen-minute window in which the same person's
 * further gated actions need no codes.
 */
export async function confirmGate(
  res: ServerResponse,
  auth: AuthContext,
  suppliedSecret: unknown,
  options: { requireMfa?: boolean; mfaCode?: unknown; store?: ConfirmStore; now?: number } = {}
): Promise<boolean> {
  // The owner listed this agent's key; it confirms on the owner's behalf.
  if (auth.ownerAgent) return true;

  if (auth.apiKey) {
    sendJson(res, 403, {
      error: 'FORBIDDEN: Destructive commands require a human session; API keys can never confirm.',
    });
    return false;
  }

  const store = options.store ?? activeConfirmStore;
  const nowMs = options.now ?? Date.now();
  const nowDate = options.now !== undefined ? new Date(options.now) : undefined;

  // Codes that are sent are always checked; only a request that sends none uses the window.
  if (
    !hasValue(suppliedSecret) &&
    !hasValue(options.mfaCode) &&
    (await store.isInWindow(auth.principal.id, nowDate))
  ) {
    return true;
  }

  const passed = await checkCodes(res, auth, suppliedSecret, options, store, nowDate);
  if (passed) {
    await store.openWindow(auth.principal.id, new Date(nowMs + CONFIRM_WINDOW_MS));
  }
  return passed;
}

function hasValue(value: unknown): boolean {
  return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null;
}

async function checkCodes(
  res: ServerResponse,
  auth: AuthContext,
  suppliedSecret: unknown,
  options: { requireMfa?: boolean; mfaCode?: unknown; now?: number },
  store: ConfirmStore,
  nowDate: Date | undefined
): Promise<boolean> {
  const normalized = normalizeConfirmCode(suppliedSecret);
  if (
    normalized &&
    (await store.consumeChallenge({
      principalId: auth.principal.id,
      scope: 'account',
      workspaceId: null,
      codeHash: hashConfirmCode(normalized),
      now: nowDate,
    }))
  ) {
    return confirmMfa(res, auth, options);
  }

  if (
    await store.hasActiveChallenge({
      principalId: auth.principal.id,
      scope: 'account',
      workspaceId: null,
      now: nowDate,
    })
  ) {
    sendJson(res, 403, { error: 'CONFIRM_CODE_INVALID: Type the code shown on the form.' });
    return false;
  }

  const stored = await dbGetConfirmSecretHash(auth.principal.id);
  if (!stored) {
    // No live code exists (for example it expired). Issue a new one and let
    // the client re-read it rather than dead-ending on setup.
    await issueAccountConfirmChallenge(auth.principal.id, { store, now: options.now });
    sendJson(res, 403, {
      error: 'CONFIRM_CODE_INVALID: That code expired. Type the new code shown on the form.',
    });
    return false;
  }

  if (typeof suppliedSecret !== 'string' || hashApiKeySecret(suppliedSecret) !== stored) {
    sendJson(res, 403, { error: 'CONFIRM_SECRET_INVALID: Confirmation secret does not match.' });
    return false;
  }

  return confirmMfa(res, auth, options);
}

export async function confirmMfa(
  res: ServerResponse,
  auth: AuthContext,
  options: { requireMfa?: boolean; mfaCode?: unknown }
): Promise<boolean> {
  if (options.requireMfa) {
    const mfa = await dbGetMfa(auth.principal.id);
    if (mfa?.confirmedAt) {
      const ok = await verifyMfaCode(auth.principal.id, mfa, options.mfaCode);
      if (!ok) {
        sendJson(res, 403, {
          error: 'MFA_CODE_INVALID: A valid authenticator code is required to complete this command.',
        });
        return false;
      }
    }
  }
  return true;
}

/**
 * Verifies a TOTP code against the enrolled secret, falling back to a one-time
 * recovery code (which is consumed on success). Returns false for a missing or
 * malformed code.
 */
export async function verifyMfaCode(principalId: string, mfa: MfaRecord, supplied: unknown): Promise<boolean> {
  if (typeof supplied !== 'string' || !supplied.trim()) return false;
  let secret: string;
  try {
    secret = decryptSecret(mfa.secretEncrypted);
  } catch {
    // A key rotation or corrupt record must fail closed, not fall open.
    return false;
  }
  if (verifyTotpCode(secret, supplied)) return true;

  // Recovery codes are one-time. Consume atomically so two concurrent step-ups
  // presenting the same code cannot both succeed.
  return dbConsumeMfaRecoveryCode(principalId, hashRecoveryCode(supplied));
}

/**
 * The confirm gate for an OAuth token on the member routes only (#82). A web app
 * signed in as a workspace owner or admin asks for a code with
 * POST /api/workspaces/:id/members/confirm-challenge, shows it to the person, and
 * sends back what they type, plus a TOTP code when they enrolled MFA. The code is
 * strictly bound to `(principalId, workspaceId, scope = 'members')` and passing
 * NEVER opens an account-wide fifteen-minute window: every add or remove needs a
 * new code. Every other gated action still refuses OAuth tokens through confirmGate.
 */
export async function oauthMemberConfirmGate(
  res: ServerResponse,
  auth: AuthContext,
  workspaceId: string,
  suppliedCode: unknown,
  mfaCode: unknown,
  options: { store?: ConfirmStore; now?: number } = {}
): Promise<boolean> {
  const store = options.store ?? activeConfirmStore;
  const nowDate = options.now !== undefined ? new Date(options.now) : undefined;
  const normalized = normalizeConfirmCode(suppliedCode);
  const consumed = normalized
    ? await store.consumeChallenge({
        principalId: auth.principal.id,
        scope: 'members',
        workspaceId,
        codeHash: hashConfirmCode(normalized),
        now: nowDate,
      })
    : false;
  if (!consumed) {
    sendJson(res, 403, {
      error:
        'CONFIRM_CODE_INVALID: Ask for a code at POST /api/workspaces/<id>/members/confirm-challenge and send the code the person typed as confirmSecret.',
    });
    return false;
  }
  return confirmMfa(res, auth, { requireMfa: true, mfaCode });
}

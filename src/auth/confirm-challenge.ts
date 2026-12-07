import { createHash, randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CONFIRM_CHALLENGE_TTL_MS = 10 * 60 * 1000;
/** After a full confirmation, further gated actions pass without codes for this long. */
export const CONFIRM_WINDOW_MS = 15 * 60 * 1000;

export type ConfirmScope = 'account' | 'members';

export interface ConfirmChallengeKey {
  principalId: string;
  scope: ConfirmScope;
  workspaceId: string | null;
}

export interface ConfirmStore {
  issueChallenge(params: ConfirmChallengeKey & { codeHash: string; expiresAt: Date }): Promise<void>;
  hasActiveChallenge(params: ConfirmChallengeKey & { now?: Date }): Promise<boolean>;
  consumeChallenge(params: ConfirmChallengeKey & { codeHash: string; now?: Date }): Promise<boolean>;
  openWindow(principalId: string, expiresAt: Date): Promise<void>;
  isInWindow(principalId: string, now?: Date): Promise<boolean>;
}

/** Generates a 6-character unambiguous human-typeable confirmation code. */
export function generateConfirmCode(): string {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i += 1) code += ALPHABET[bytes[i]! % ALPHABET.length];
  return code;
}

/** Normalizes a user-supplied confirmation code (trimmed, uppercase), or returns null if empty/non-string. */
export function normalizeConfirmCode(supplied: unknown): string | null {
  if (typeof supplied !== 'string') return null;
  const trimmed = supplied.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Computes the SHA-256 hex digest of a normalized confirmation code. */
export function hashConfirmCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
}

interface StoredChallenge {
  principalId: string;
  scope: ConfirmScope;
  workspaceId: string | null;
  codeHash: string;
  expiresAtMs: number;
  consumedAtMs: number | null;
}

/**
 * In-memory ConfirmStore for pure unit tests running without Postgres.
 * Mirrors the Postgres schema semantics: stores SHA-256 hashes only (never
 * plaintext codes), enforces single-use atomic consumption, strict scope &
 * workspace binding, and 15-minute account-wide confirm windows.
 */
export function createInMemoryConfirmStore(): ConfirmStore & {
  readonly challenges: ReadonlyArray<Readonly<StoredChallenge>>;
  readonly windows: ReadonlyMap<string, number>;
} {
  const challenges: StoredChallenge[] = [];
  const windows = new Map<string, number>();

  const matchesKey = (row: StoredChallenge, key: ConfirmChallengeKey): boolean =>
    row.principalId === key.principalId &&
    row.scope === key.scope &&
    row.workspaceId === key.workspaceId;

  return {
    challenges,
    windows,
    async issueChallenge({ principalId, scope, workspaceId, codeHash, expiresAt }) {
      if (scope === 'account' && workspaceId !== null) {
        throw new Error('Account confirm challenges must not set workspaceId');
      }
      if (scope === 'members' && !workspaceId) {
        throw new Error('Members confirm challenges must set workspaceId');
      }
      // Replace any prior unconsumed challenge for the same (principal, scope, workspace).
      for (let i = challenges.length - 1; i >= 0; i -= 1) {
        const row = challenges[i]!;
        if (row.consumedAtMs === null && matchesKey(row, { principalId, scope, workspaceId })) {
          challenges.splice(i, 1);
        }
      }
      challenges.push({
        principalId,
        scope,
        workspaceId,
        codeHash,
        expiresAtMs: expiresAt.getTime(),
        consumedAtMs: null,
      });
    },
    async hasActiveChallenge({ principalId, scope, workspaceId, now }) {
      const nowMs = (now ?? new Date()).getTime();
      return challenges.some(
        (row) =>
          matchesKey(row, { principalId, scope, workspaceId }) &&
          row.consumedAtMs === null &&
          row.expiresAtMs > nowMs
      );
    },
    async consumeChallenge({ principalId, scope, workspaceId, codeHash, now }) {
      const nowMs = (now ?? new Date()).getTime();
      const row = challenges.find(
        (candidate) =>
          matchesKey(candidate, { principalId, scope, workspaceId }) &&
          candidate.codeHash === codeHash &&
          candidate.consumedAtMs === null &&
          candidate.expiresAtMs > nowMs
      );
      if (!row) return false;
      row.consumedAtMs = nowMs;
      return true;
    },
    async openWindow(principalId, expiresAt) {
      const nextMs = expiresAt.getTime();
      const existing = windows.get(principalId) ?? 0;
      windows.set(principalId, Math.max(existing, nextMs));
    },
    async isInWindow(principalId, now) {
      const until = windows.get(principalId);
      if (until === undefined) return false;
      const nowMs = (now ?? new Date()).getTime();
      if (until > nowMs) return true;
      windows.delete(principalId);
      return false;
    },
  };
}

// Legacy synchronous in-memory helpers kept for existing unit tests.
type PendingChallenge = { codeHash: string; expiresAt: number };

const pending = new Map<string, PendingChallenge>();
const legacyWindows = new Map<string, number>();

/** Starts (or restarts) the no-codes window after a person passed the full gate. */
export function openConfirmWindow(principalId: string, now = Date.now()): number {
  const until = now + CONFIRM_WINDOW_MS;
  legacyWindows.set(principalId, until);
  return until;
}

export function inConfirmWindow(principalId: string, now = Date.now()): boolean {
  const until = legacyWindows.get(principalId);
  if (until === undefined) return false;
  if (until > now) return true;
  legacyWindows.delete(principalId);
  return false;
}

/** A fresh code the human types back. Replaces any unused code for that person. */
export function issueConfirmChallenge(
  principalId: string,
  now = Date.now()
): { code: string; expiresAt: string } {
  const code = generateConfirmCode();
  const expiresAt = now + CONFIRM_CHALLENGE_TTL_MS;
  pending.set(principalId, { codeHash: hashConfirmCode(code), expiresAt });
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}

export function hasConfirmChallenge(principalId: string, now = Date.now()): boolean {
  const row = pending.get(principalId);
  return Boolean(row && row.expiresAt > now);
}

/** True only when the typed value is the live code. A match is single-use. */
export function acceptConfirmChallenge(principalId: string, supplied: unknown, now = Date.now()): boolean {
  const normalized = normalizeConfirmCode(supplied);
  if (!normalized) return false;
  const row = pending.get(principalId);
  if (!row || row.expiresAt <= now) return false;
  if (row.codeHash !== hashConfirmCode(normalized)) return false;
  pending.delete(principalId);
  return true;
}

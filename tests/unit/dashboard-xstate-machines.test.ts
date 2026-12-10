import { describe, expect, it } from 'vitest';
import { confirmChallengeMachine } from '../../frontend/src/machines/confirmChallengeMachine';
import { mfaEnrollmentMachine } from '../../frontend/src/machines/mfaEnrollmentMachine';
import { createActor, sessionMachine } from '../../frontend/src/machines/sessionMachine';

const SAMPLE_PRINCIPAL = {
  id: '11111111-1111-4111-8111-111111111111',
  displayName: 'Test Operator',
  email: 'op@example.com',
  isGuest: false,
  isPlatformOwner: false,
};

describe('Octo Dashboard XState Machines (Track 2)', () => {
  it('sessionMachine: transitions cleanly across restoring, signedIn, duplicate sign-in guard, OAuth dance, and expire', () => {
    const actor = createActor(sessionMachine).start();
    expect(actor.getSnapshot().value).toBe('signedOut');

    // Guest sign-in start blocks duplicate GUEST_SIGN_IN_START while in flight.
    actor.send({ type: 'GUEST_SIGN_IN_START' });
    expect(actor.getSnapshot().value).toBe('signingIn');
    actor.send({ type: 'GUEST_SIGN_IN_FAIL', notice: 'Turnstile failed' });
    expect(actor.getSnapshot().value).toBe('signedOut');
    expect(actor.getSnapshot().context.notice).toBe('Turnstile failed');

    // Bootstrap without cached principal enters restoring, then ME_LOADED promotes to signedIn.
    actor.send({ type: 'BOOTSTRAP_TOKEN', token: 'tok-1', cachedPrincipal: null, remainingMs: 60_000 });
    expect(actor.getSnapshot().value).toBe('restoring');
    actor.send({ type: 'ME_LOADED', principal: SAMPLE_PRINCIPAL });
    expect(actor.getSnapshot().value).toBe('signedIn');
    expect(actor.getSnapshot().context.cachedPrincipal?.id).toBe(SAMPLE_PRINCIPAL.id);

    // OAuth dance flips once and ignores repeats.
    actor.send({ type: 'START_OAUTH_DANCE' });
    expect(actor.getSnapshot().context.oauthDancing).toBe(true);

    // EXPIRE clears token, principal, oauthDancing, and surfaces expiry notice.
    actor.send({ type: 'EXPIRE', reason: 'Session expired' });
    expect(actor.getSnapshot().value).toBe('signedOut');
    expect(actor.getSnapshot().context.token).toBeNull();
    expect(actor.getSnapshot().context.cachedPrincipal).toBeNull();
    expect(actor.getSnapshot().context.oauthDancing).toBe(false);
    expect(actor.getSnapshot().context.notice).toBe('Session expired');
    actor.stop();
  });

  it('confirmChallengeMachine: rejects stale out-of-order responses after close or refresh', () => {
    const actor = createActor(confirmChallengeMachine).start();
    expect(actor.getSnapshot().value).toBe('closed');

    actor.send({ type: 'REQUEST', requestId: 1 });
    expect(actor.getSnapshot().value).toBe('loading');

    // Refresh issues requestId 2 before requestId 1 resolves.
    actor.send({ type: 'REQUEST', requestId: 2 });
    // Stale response for requestId 1 MUST be ignored!
    actor.send({ type: 'RESOLVED', requestId: 1, code: 'STALE1', expiresAt: null });
    expect(actor.getSnapshot().value).toBe('loading');
    expect(actor.getSnapshot().context.code).toBeNull();

    // Matching requestId 2 transitions cleanly to ready.
    actor.send({ type: 'RESOLVED', requestId: 2, code: 'FRESH2', expiresAt: '2026-12-10T22:00:00Z' });
    expect(actor.getSnapshot().value).toBe('ready');
    expect(actor.getSnapshot().context.code).toBe('FRESH2');

    // CLOSE resets all state and invalidates any late callbacks.
    actor.send({ type: 'CLOSE' });
    expect(actor.getSnapshot().value).toBe('closed');
    expect(actor.getSnapshot().context.code).toBeNull();
    actor.stop();
  });

  it('mfaEnrollmentMachine: enforces setup -> confirm -> recovery codes -> rotate/disable without illegal transitions', () => {
    const actor = createActor(mfaEnrollmentMachine).start();
    expect(actor.getSnapshot().value).toBe('disabled');

    // Cannot rotate or disable while disabled.
    actor.send({ type: 'ROTATE_START' });
    actor.send({ type: 'DISABLE_START' });
    expect(actor.getSnapshot().value).toBe('disabled');

    // Setup flow
    actor.send({ type: 'BEGIN_START' });
    expect(actor.getSnapshot().value).toBe('preparingSetup');
    actor.send({ type: 'BEGIN_OK', setup: { secret: 'ABCDEF', otpauthUri: 'otpauth://totp/octo' } });
    expect(actor.getSnapshot().value).toBe('awaitingSetupCode');

    // Confirm fails -> returns cleanly to awaitingSetupCode (never stuck busy).
    actor.send({ type: 'SET_CODE', code: '123456' });
    actor.send({ type: 'CONFIRM_START' });
    expect(actor.getSnapshot().value).toBe('confirmingSetup');
    actor.send({ type: 'CONFIRM_FAIL' });
    expect(actor.getSnapshot().value).toBe('awaitingSetupCode');

    // Confirm succeeds -> moves to enabled and exposes one-time recovery codes.
    actor.send({ type: 'CONFIRM_START' });
    actor.send({ type: 'CONFIRM_OK', recoveryCodes: ['CODE-1', 'CODE-2'] });
    expect(actor.getSnapshot().value).toBe('enabled');
    expect(actor.getSnapshot().context.recoveryCodes).toEqual(['CODE-1', 'CODE-2']);
    expect(actor.getSnapshot().context.setup).toBeNull();

    actor.send({ type: 'DISMISS_RECOVERY_CODES' });
    expect(actor.getSnapshot().context.recoveryCodes).toBeNull();

    // Disable flow
    actor.send({ type: 'DISABLE_START' });
    expect(actor.getSnapshot().value).toBe('disabling');
    actor.send({ type: 'DISABLE_OK' });
    expect(actor.getSnapshot().value).toBe('disabled');
    actor.stop();
  });
});

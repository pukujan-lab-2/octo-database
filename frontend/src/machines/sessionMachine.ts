import { assign, createActor, setup } from "xstate";
import type { Principal } from "../lib/types";

export { createActor };

export const DEFAULT_IDLE_TIMEOUT_MS = 20 * 60 * 1000;

export interface SessionMachineContext {
  token: string | null;
  cachedPrincipal: Principal | null;
  notice: string | null;
  remainingMs: number;
  oauthDancing: boolean;
}

export type SessionMachineEvent =
  | { type: "BOOTSTRAP_TOKEN"; token: string; cachedPrincipal: Principal | null; remainingMs?: number }
  | { type: "BOOTSTRAP_NOTICE"; notice: string }
  | { type: "GUEST_SIGN_IN_START" }
  | { type: "GUEST_SIGN_IN_OK"; token: string; principal: Principal; remainingMs?: number }
  | { type: "GUEST_SIGN_IN_FAIL"; notice: string }
  | { type: "ME_LOADED"; principal: Principal }
  | { type: "TICK"; remainingMs: number }
  | { type: "START_OAUTH_DANCE" }
  | { type: "SET_NOTICE"; notice: string | null }
  | { type: "EXPIRE"; reason: string };

/**
 * Finite state machine governing Octo dashboard session authentication,
 * restoration, 20-minute idle/expiry lock, and OAuth connector handoff.
 *
 * States:
 *   - `signedOut`: no active session token (may display an expiry/error notice)
 *   - `signingIn`: guest sign-in request in flight (blocks duplicate submissions)
 *   - `restoring`: token present, awaiting `/api/me` without cached principal
 *   - `signedIn`: active authenticated session (optionally handing off OAuth dance)
 */
export const sessionMachine = setup({
  types: {
    context: {} as SessionMachineContext,
    events: {} as SessionMachineEvent,
  },
}).createMachine({
  id: "octoSession",
  initial: "signedOut",
  context: {
    token: null,
    cachedPrincipal: null,
    notice: null,
    remainingMs: DEFAULT_IDLE_TIMEOUT_MS,
    oauthDancing: false,
  },
  on: {
    SET_NOTICE: {
      actions: assign({ notice: ({ event }) => event.notice }),
    },
    EXPIRE: {
      target: ".signedOut",
      actions: assign({
        token: () => null,
        cachedPrincipal: () => null,
        notice: ({ event }) => event.reason,
        remainingMs: () => DEFAULT_IDLE_TIMEOUT_MS,
        oauthDancing: () => false,
      }),
    },
  },
  states: {
    signedOut: {
      on: {
        BOOTSTRAP_NOTICE: {
          actions: assign({ notice: ({ event }) => event.notice }),
        },
        BOOTSTRAP_TOKEN: [
          {
            guard: ({ event }) => Boolean(event.cachedPrincipal),
            target: "signedIn",
            actions: assign({
              token: ({ event }) => event.token,
              cachedPrincipal: ({ event }) => event.cachedPrincipal,
              notice: () => null,
              remainingMs: ({ event }) => event.remainingMs ?? DEFAULT_IDLE_TIMEOUT_MS,
              oauthDancing: () => false,
            }),
          },
          {
            target: "restoring",
            actions: assign({
              token: ({ event }) => event.token,
              cachedPrincipal: () => null,
              notice: () => null,
              remainingMs: ({ event }) => event.remainingMs ?? DEFAULT_IDLE_TIMEOUT_MS,
              oauthDancing: () => false,
            }),
          },
        ],
        GUEST_SIGN_IN_START: {
          target: "signingIn",
        },
      },
    },
    signingIn: {
      on: {
        GUEST_SIGN_IN_OK: {
          target: "signedIn",
          actions: assign({
            token: ({ event }) => event.token,
            cachedPrincipal: ({ event }) => event.principal,
            notice: () => null,
            remainingMs: ({ event }) => event.remainingMs ?? DEFAULT_IDLE_TIMEOUT_MS,
            oauthDancing: () => false,
          }),
        },
        GUEST_SIGN_IN_FAIL: {
          target: "signedOut",
          actions: assign({
            notice: ({ event }) => event.notice,
          }),
        },
      },
    },
    restoring: {
      on: {
        ME_LOADED: {
          target: "signedIn",
          actions: assign({
            cachedPrincipal: ({ event }) => event.principal,
          }),
        },
        TICK: {
          actions: assign({
            remainingMs: ({ event }) => event.remainingMs,
          }),
        },
      },
    },
    signedIn: {
      on: {
        ME_LOADED: {
          actions: assign({
            cachedPrincipal: ({ event }) => event.principal,
          }),
        },
        TICK: {
          actions: assign({
            remainingMs: ({ event }) => event.remainingMs,
          }),
        },
        START_OAUTH_DANCE: {
          guard: ({ context }) => !context.oauthDancing,
          actions: assign({ oauthDancing: () => true }),
        },
      },
    },
  },
});

import { assign, setup } from "xstate";

export interface ConfirmChallengeContext {
  code: string | null;
  expiresAt: string | null;
  error: string | null;
  requestId: number;
}

export type ConfirmChallengeEvent =
  | { type: "REQUEST"; requestId: number }
  | { type: "RESOLVED"; requestId: number; code: string; expiresAt: string | null }
  | { type: "REJECTED"; requestId: number; error: string }
  | { type: "CLOSE" };

/**
 * Finite state machine governing Octo's short-lived destructive-action
 * confirmation challenge lifecycle.
 *
 * Uses a monotonic `requestId` guard so stale in-flight HTTP responses
 * arriving after a dialog closes or refreshes are strictly ignored.
 */
export const confirmChallengeMachine = setup({
  types: {
    context: {} as ConfirmChallengeContext,
    events: {} as ConfirmChallengeEvent,
  },
}).createMachine({
  id: "octoConfirmChallenge",
  initial: "closed",
  context: {
    code: null,
    expiresAt: null,
    error: null,
    requestId: 0,
  },
  on: {
    CLOSE: {
      target: ".closed",
      actions: assign({
        code: () => null,
        expiresAt: () => null,
        error: () => null,
        requestId: ({ context }) => context.requestId + 1,
      }),
    },
    REQUEST: {
      target: ".loading",
      actions: assign({
        error: () => null,
        requestId: ({ event }) => event.requestId,
      }),
    },
  },
  states: {
    closed: {},
    loading: {
      on: {
        RESOLVED: {
          guard: ({ context, event }) => event.requestId === context.requestId,
          target: "ready",
          actions: assign({
            code: ({ event }) => event.code,
            expiresAt: ({ event }) => event.expiresAt,
            error: () => null,
          }),
        },
        REJECTED: {
          guard: ({ context, event }) => event.requestId === context.requestId,
          target: "error",
          actions: assign({
            code: () => null,
            expiresAt: () => null,
            error: ({ event }) => event.error,
          }),
        },
      },
    },
    ready: {},
    error: {},
  },
});

import { assign, setup } from "xstate";

export interface MfaSetupPayload {
  secret: string;
  otpauthUri: string;
}

export interface MfaEnrollmentContext {
  setup: MfaSetupPayload | null;
  code: string;
  recoveryCodes: string[] | null;
}

export type MfaEnrollmentEvent =
  | { type: "SYNC_ENABLED"; enabled: boolean }
  | { type: "SET_CODE"; code: string }
  | { type: "BEGIN_START" }
  | { type: "BEGIN_OK"; setup: MfaSetupPayload }
  | { type: "BEGIN_FAIL" }
  | { type: "CANCEL_SETUP" }
  | { type: "CONFIRM_START" }
  | { type: "CONFIRM_OK"; recoveryCodes: string[] }
  | { type: "CONFIRM_FAIL" }
  | { type: "ROTATE_START" }
  | { type: "ROTATE_OK"; recoveryCodes: string[] }
  | { type: "ROTATE_FAIL" }
  | { type: "DISABLE_START" }
  | { type: "DISABLE_OK" }
  | { type: "DISABLE_FAIL" }
  | { type: "DISMISS_RECOVERY_CODES" };

/**
 * Finite state machine governing two-factor (MFA) setup, verification,
 * recovery-code rotation, and disablement in Octo's Access view.
 *
 * Prevents duplicate submissions while an MFA API call is in flight and makes
 * half-enrolled states unreachable.
 */
export const mfaEnrollmentMachine = setup({
  types: {
    context: {} as MfaEnrollmentContext,
    events: {} as MfaEnrollmentEvent,
  },
}).createMachine({
  id: "octoMfaEnrollment",
  initial: "disabled",
  context: {
    setup: null,
    code: "",
    recoveryCodes: null,
  },
  on: {
    SET_CODE: {
      actions: assign({ code: ({ event }) => event.code }),
    },
    DISMISS_RECOVERY_CODES: {
      actions: assign({ recoveryCodes: () => null }),
    },
  },
  states: {
    disabled: {
      on: {
        SYNC_ENABLED: {
          guard: ({ event }) => event.enabled,
          target: "enabled",
          actions: assign({ setup: () => null }),
        },
        BEGIN_START: {
          target: "preparingSetup",
        },
      },
    },
    preparingSetup: {
      on: {
        BEGIN_OK: {
          target: "awaitingSetupCode",
          actions: assign({
            setup: ({ event }) => event.setup,
            recoveryCodes: () => null,
            code: () => "",
          }),
        },
        BEGIN_FAIL: {
          target: "disabled",
        },
      },
    },
    awaitingSetupCode: {
      on: {
        SYNC_ENABLED: {
          guard: ({ event }) => event.enabled,
          target: "enabled",
          actions: assign({ setup: () => null, code: () => "" }),
        },
        CANCEL_SETUP: {
          target: "disabled",
          actions: assign({ setup: () => null, code: () => "" }),
        },
        CONFIRM_START: {
          target: "confirmingSetup",
        },
      },
    },
    confirmingSetup: {
      on: {
        CONFIRM_OK: {
          target: "enabled",
          actions: assign({
            recoveryCodes: ({ event }) => event.recoveryCodes,
            setup: () => null,
            code: () => "",
          }),
        },
        CONFIRM_FAIL: {
          target: "awaitingSetupCode",
        },
      },
    },
    enabled: {
      on: {
        SYNC_ENABLED: {
          guard: ({ event }) => !event.enabled,
          target: "disabled",
          actions: assign({ setup: () => null }),
        },
        ROTATE_START: {
          target: "rotatingCodes",
        },
        DISABLE_START: {
          target: "disabling",
        },
      },
    },
    rotatingCodes: {
      on: {
        ROTATE_OK: {
          target: "enabled",
          actions: assign({
            recoveryCodes: ({ event }) => event.recoveryCodes,
            code: () => "",
          }),
        },
        ROTATE_FAIL: {
          target: "enabled",
        },
      },
    },
    disabling: {
      on: {
        DISABLE_OK: {
          target: "disabled",
          actions: assign({
            code: () => "",
            recoveryCodes: () => null,
            setup: () => null,
          }),
        },
        DISABLE_FAIL: {
          target: "enabled",
        },
      },
    },
  },
});

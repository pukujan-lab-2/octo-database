import { useCallback, useEffect, useRef } from "react";
import { useMachine } from "@xstate/react";
import { api, errorMessage } from "@/lib/api";
import { confirmChallengeMachine } from "@/machines/confirmChallengeMachine";

/** Destructive and credential-creating calls are gated behind a short-lived
 *  code that a human types. Fetch a fresh code each time a gated form opens. */
export function useConfirmChallenge(open: boolean) {
  const [snapshot, send] = useMachine(confirmChallengeMachine);
  const seqRef = useRef(0);

  const request = useCallback(async () => {
    const requestId = ++seqRef.current;
    send({ type: "REQUEST", requestId });
    try {
      const result = await api.post<{ code: string; expiresAt?: string }>("/api/me/confirm-challenge", {});
      send({
        type: "RESOLVED",
        requestId,
        code: result.code,
        expiresAt: result.expiresAt ?? null,
      });
    } catch (err) {
      send({
        type: "REJECTED",
        requestId,
        error: errorMessage(err),
      });
    }
  }, [send]);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      send({ type: "CLOSE" });
      return;
    }
    void request();
  }, [open, request, send]);

  return {
    code: snapshot.context.code,
    expiresAt: snapshot.context.expiresAt,
    loading: snapshot.matches("loading"),
    error: snapshot.context.error,
    refresh: request,
  };
}

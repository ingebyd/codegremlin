// The open session's role switch request, connected to the daemon client (ROLE-198). A daemon before protocol 47 has
// no `role_switch`: nothing is pending there and the hook gives null.
import { useCallback, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { CommandError, supportsRoleSwitch, type ClientError, type RoleSwitchDecision } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useSession } from "@code-gremlin/client/react";
import type { RoleSwitchActions } from "./RoleSwitchCard";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

/** Why an answer failed; null when there is nothing to say: the request is gone (answered elsewhere, turn stopped). */
export function roleSwitchErrorText(t: TFunction, error: ClientError): string | null {
  switch (error.code) {
    case "role_switch_request_gone":
    case "unknown_session":
      return null;
    case "not_connected":
    case "connection_lost":
      return t(`roleSwitch.error.${error.code}`);
    default:
      return t("roleSwitch.error.other", { code: error.code });
  }
}

/**
 * Answers of the open session's pending role switch: one at a time (the buttons wait while it is on its way). A request
 * that is gone by then is not an error to show: its card goes with the session's next update. Null while nothing is
 * pending.
 */
export function useRoleSwitchActions(sessionId: string): RoleSwitchActions | null {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const supported = useDaemonState((st) => supportsRoleSwitch(st.protocol));
  // Without the link an answer cannot go: the card stays, its buttons wait for the connection (codex round 1).
  const connected = useConnection().status === "connected";
  const session = useSession(sessionId);
  const requestId = supported && session?.status === "waiting" ? session.roleSwitchRequest?.id : undefined;
  const [sending, setSending] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ requestId: string; error: ClientError } | null>(null);
  const onReply = useCallback(
    (decision: RoleSwitchDecision) => {
      if (!requestId || sending === requestId) return;
      setSending(requestId);
      setFailed(null);
      client.roleSwitchReply(sessionId, requestId, decision).then(
        () => setSending((cur) => (cur === requestId ? null : cur)),
        (e: unknown) => {
          setSending((cur) => (cur === requestId ? null : cur));
          setFailed({ requestId, error: asError(e) });
        },
      );
    },
    [client, sessionId, requestId, sending],
  );
  const error = failed && failed.requestId === requestId ? roleSwitchErrorText(t, failed.error) : null;
  return useMemo(
    () => (requestId ? { requestId, onReply, busy: !connected || sending === requestId, ...(error ? { error } : {}) } : null),
    [requestId, onReply, sending, error, connected],
  );
}

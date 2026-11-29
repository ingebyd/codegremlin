// Sign-ins of connectors started in this window (LINK-105): kept while the window lives, so switching sections
// keeps «Ждём входа», and read by the right panel too (a first sign-in under way is not «нужно переподключить»).
import { useMemo } from "react";
import { useDaemonState } from "@code-gremlin/client/react";
import { create } from "zustand";
import type { ConnectorLoginView, DeviceCode } from "./phase";

/** A sign-in started here: its id (the end comes in `state.mcp.logins`) and the URL to open again. */
export interface LoginStart {
  loginId: string;
  url: string;
  /** Started while the connector was not connected: «Отменить» takes it back to «не подключён». */
  fresh: boolean;
  /** A device flow (LINK-107): the code the user enters at `url` before `expiresAt`. */
  device?: DeviceCode;
}

export const useStarts = create<{ starts: Readonly<Record<string, LoginStart>> }>(() => ({ starts: {} }));

export const setStart = (id: string, start: LoginStart | null) =>
  useStarts.setState(({ starts }) => {
    const next = { ...starts };
    if (start) next[id] = start;
    else delete next[id];
    return { starts: next };
  });

/** Test hook: forget the sign-ins started here. */
export function resetConnectorsUi() {
  useStarts.setState({ starts: {} });
}

/**
 * The sign-ins started here that still say something, by connector id. One the client does not know any more was
 * forgotten by a reconnect (the client records a login before `connectConnector` resolves): its URL is dead, it
 * is not pending. One that worked is over: what the connector is now is its status.
 */
export function useConnectorLogins(): Readonly<Record<string, ConnectorLoginView>> {
  const starts = useStarts((x) => x.starts);
  const logins = useDaemonState((x) => x.mcp.logins);
  return useMemo(() => {
    const out: Record<string, ConnectorLoginView> = {};
    for (const [id, start] of Object.entries(starts)) {
      const entry = logins[start.loginId];
      if (!entry || entry.status === "done") continue;
      out[id] = { status: entry.status, fresh: start.fresh, ...(entry.error ? { error: entry.error } : {}), ...(start.device ? { device: start.device } : {}) };
    }
    return out;
  }, [starts, logins]);
}

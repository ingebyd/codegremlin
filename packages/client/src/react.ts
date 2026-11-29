// Thin React bindings over DaemonClient: a provider and hooks. React is a peer dependency.
import { createContext, createElement, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { DaemonClient } from "./client.ts";
import type {
  ClientState,
  ConnectionState,
  ConnectionsState,
  DaemonClientOptions,
  ErrorEntry,
  ModelsState,
  SessionMeta,
  TranscriptState,
} from "./types.ts";

const ClientContext = createContext<DaemonClient | null>(null);

export type DaemonProviderProps =
  | ({
      /** Daemon port on 127.0.0.1 (from the preload). */
      port: number;
      /** Daemon token (from the preload). */
      token: string;
      /** Read once per port and token. */
      options?: Omit<DaemonClientOptions, "port" | "token" | "url">;
      client?: undefined;
      children?: ReactNode;
    })
  | {
      /** A client made elsewhere (tests, galleries). The provider starts and stops it. */
      client: DaemonClient;
      port?: undefined;
      token?: undefined;
      options?: undefined;
      children?: ReactNode;
    };

/**
 * Gives the tree a connected DaemonClient. With `port` and `token` it makes the client itself and
 * makes a new one when either changes. Connects on mount, disconnects on unmount.
 */
export function DaemonProvider(props: DaemonProviderProps): ReactNode {
  const { port, token, client: given } = props;
  const options = props.options;
  // `options` is read with the port and token only, so an inline object does not reconnect every render.
  const client = useMemo(
    () => given ?? new DaemonClient({ ...options, port: port!, token: token! }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [given, port, token],
  );
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  return createElement(ClientContext.Provider, { value: client }, props.children);
}

/** The client, for commands (`create`, `open`, `prompt`, `abort`, `delete`, `reconnectNow`, ...). */
export function useDaemonClient(): DaemonClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useDaemonClient must be used inside <DaemonProvider>");
  return client;
}

/**
 * A slice of the client state. The selector must return a part of the state (or another value
 * that keeps its identity while unchanged), as with `useSyncExternalStore`.
 */
export function useDaemonState<T>(selector: (state: ClientState) => T): T {
  const client = useDaemonClient();
  const get = () => selector(client.getState());
  return useSyncExternalStore(client.subscribe, get, get);
}

export function useConnection(): ConnectionState {
  return useDaemonState(selectConnection);
}

export function useSessions(): readonly SessionMeta[] {
  return useDaemonState(selectSessions);
}

export function useSession(id: string | null | undefined): SessionMeta | undefined {
  return useDaemonState((s) => (id == null ? undefined : s.sessions.find((x) => x.id === id)));
}

export function useModels(): ModelsState {
  return useDaemonState(selectModels);
}

/** Provider connections (SPEC 4.1); change them with `useDaemonClient().addConnection(...)` and the like. */
export function useProviderConnections(): ConnectionsState {
  return useDaemonState(selectConnections);
}

/** The open session's transcript, or null. Open one with `useDaemonClient().open(id)`. */
export function useTranscript(): TranscriptState | null {
  return useDaemonState(selectTranscript);
}

export function useDaemonErrors(): readonly ErrorEntry[] {
  return useDaemonState(selectErrors);
}

const selectConnection = (s: ClientState) => s.connection;
const selectSessions = (s: ClientState) => s.sessions;
const selectModels = (s: ClientState) => s.models;
const selectConnections = (s: ClientState) => s.connections;
const selectTranscript = (s: ClientState) => s.transcript;
const selectErrors = (s: ClientState) => s.errors;

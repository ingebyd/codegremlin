// A real DaemonClient over a scripted socket, for renderer tests: the test sees what the client
// sends and pushes what the daemon would answer.
import { act } from "@testing-library/react";
import { DaemonClient, PROTOCOL_VERSION, type ChatMessage, type ClientMessage, type ModelInfo, type PermissionRulesState, type RoleInfo, type ServerMessage, type SessionMeta, type SocketLike } from "@code-gremlin/client";

type Listener = (ev?: any) => void;

class FakeSocket implements SocketLike {
  readyState = 0;
  private listeners: Record<string, Listener[]> = {};
  constructor(private readonly daemon: FakeDaemon) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }
  addEventListener(type: string, listener: Listener) {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: string) {
    this.daemon.receive(this, JSON.parse(data) as ClientMessage);
  }
  close() {
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }
  emit(type: string, ev?: unknown) {
    for (const l of this.listeners[type] ?? []) l(ev);
  }
}

export interface FakeDaemonInit {
  sessions?: SessionMeta[];
  models?: ModelInfo[];
  llmOnline?: boolean;
  llmUrl?: string;
  /** Permission rules of `init`: built-in ones (new sessions in Auto) by default; null sends none (a daemon before M4). */
  permissionRules?: PermissionRulesState | null;
  /** `protocolVersion` of `init` (POLISH-065): the app's by default; null sends none (an older daemon). */
  protocolVersion?: number | null;
  /** Messages `open` answers with, by session id (an empty transcript otherwise). */
  messages?: Record<string, ChatMessage[]>;
  /** The snapshot's waiting messages (POLISH-121), by session id. */
  waiting?: Record<string, ChatMessage[]>;
  /** `roles` of `init` (ROLE-187); absent sends none. */
  roles?: RoleInfo[];
}

const DEFAULT_RULES: PermissionRulesState = { defaultMode: "auto", auto: { allow: [], deny: [] }, projects: [] };

export class FakeDaemon {
  readonly sent: ClientMessage[] = [];
  readonly client: DaemonClient;
  private socket: FakeSocket | null = null;
  /** The daemon rejects the next `hello` with `auth_failed` (it restarted with another token). */
  rejectToken = false;
  constructor(private init: FakeDaemonInit = {}) {
    this.client = new DaemonClient({ url: "ws://fake", token: "t", createSocket: () => (this.socket = new FakeSocket(this)) });
  }

  receive(socket: FakeSocket, msg: ClientMessage) {
    this.sent.push(msg);
    if (msg.t === "hello" && this.rejectToken) {
      this.reply(socket, { t: "error", code: "auth_failed" } as ServerMessage);
      queueMicrotask(() => queueMicrotask(() => socket.close()));
      return;
    }
    if (msg.t === "hello") {
      this.reply(socket, {
        t: "init",
        ...(this.init.protocolVersion === null ? {} : { protocolVersion: this.init.protocolVersion ?? PROTOCOL_VERSION }),
        sessions: this.init.sessions ?? [],
        models: this.init.models ?? [],
        defaultModel: this.init.models?.[0]?.id ?? null,
        llmUrl: this.init.llmUrl ?? "http://127.0.0.1:9931/v1",
        llmOnline: this.init.llmOnline ?? true,
        ...(this.init.permissionRules === null ? {} : { permissionRules: this.init.permissionRules ?? DEFAULT_RULES }),
        ...(this.init.roles ? { roles: this.init.roles } : {}),
      });
    }
    if (msg.t === "open") {
      const waiting = this.init.waiting?.[msg.id];
      this.reply(socket, { t: "snapshot", id: msg.id, messages: this.init.messages?.[msg.id] ?? [], ...(waiting ? { waiting } : {}) } as ServerMessage);
    }
  }

  private reply(socket: FakeSocket, msg: ServerMessage) {
    queueMicrotask(() => socket.emit("message", { data: JSON.stringify(msg) }));
  }

  /** Pushes a server message and lets React settle. */
  async push(msg: ServerMessage) {
    await act(async () => {
      this.socket!.emit("message", { data: JSON.stringify(msg) });
      await Promise.resolve();
    });
  }

  /** The socket starts closing but has not reported `close` yet: the client still says connected. */
  closing() {
    this.socket!.readyState = 2;
  }

  /** The connection drops; the next `init` (after the client reconnects) carries `init`. */
  async drop(init: FakeDaemonInit) {
    this.init = { ...this.init, ...init };
    await act(async () => {
      this.socket!.close();
      await Promise.resolve();
    });
  }

  /** Client messages of a type, without `hello`. */
  of<T extends ClientMessage["t"]>(t: T): Extract<ClientMessage, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ClientMessage, { t: T }> => m.t === t);
  }
}

export function session(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: "s1",
    parentId: null,
    title: "Демон: протокол сессий",
    repoRoot: "/Users/me/dev/Code-Gremlin",
    cwd: "/Users/me/dev/Code-Gremlin",
    branch: null,
    isolation: "in-place",
    model: { connectionId: "local", modelId: "qwen3.8-27b" },
    permissionMode: "bypass",
    status: "done",
    recap: "",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

/** Waits until the client is connected (init applied). */
export async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

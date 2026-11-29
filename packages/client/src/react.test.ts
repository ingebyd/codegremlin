// React bindings with the test renderer, against a real daemon (fake LLM, temporary GREMLIN_HOME).
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createElement, StrictMode, type ReactElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { DaemonClient } from "./client.ts";
import {
  DaemonProvider,
  useConnection,
  useDaemonClient,
  useDaemonErrors,
  useModels,
  useSession,
  useSessions,
  useTranscript,
} from "./react.ts";
import {
  MODELS,
  TEST_TOKEN,
  makeHome,
  startDaemon,
  startFakeModelsServer,
  type TestDaemon,
  type TestHome,
} from "./testing/daemon.ts";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let home: TestHome;
let d: TestDaemon;
let renderer: ReactTestRenderer | undefined;

beforeEach(async () => {
  home = await makeHome();
  d = await startDaemon(home);
});

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  await d.stop();
  await home.dispose();
});

/** Hook values from the last render. */
interface Seen {
  client: DaemonClient;
  connection: ReturnType<typeof useConnection>;
  sessions: ReturnType<typeof useSessions>;
  models: ReturnType<typeof useModels>;
  transcript: ReturnType<typeof useTranscript>;
  errors: ReturnType<typeof useDaemonErrors>;
  session: ReturnType<typeof useSession>;
  renders: number;
}

function Probe({ seen, sessionId }: { seen: Partial<Seen>; sessionId?: string }): ReactNode {
  seen.client = useDaemonClient();
  seen.connection = useConnection();
  seen.sessions = useSessions();
  seen.models = useModels();
  seen.transcript = useTranscript();
  seen.errors = useDaemonErrors();
  seen.session = useSession(sessionId);
  seen.renders = (seen.renders ?? 0) + 1;
  return null;
}

async function render(node: ReactElement): Promise<void> {
  await act(async () => {
    renderer = create(node);
  });
}

/** Lets the client and React settle until `pred` holds. */
async function until(pred: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await act(async () => {
      await Bun.sleep(5);
    });
  }
}

describe("React bindings", () => {
  test("provider by port and token: hooks follow connection, sessions, models and transcript", async () => {
    const seen: Partial<Seen> = {};
    await render(createElement(DaemonProvider, { port: d.port, token: TEST_TOKEN }, createElement(Probe, { seen })));
    expect(["connecting", "connected"]).toContain(seen.connection!.status);
    await until(() => seen.connection?.status === "connected", "connected");
    expect(seen.models).toEqual({ loaded: true, models: MODELS, defaultModel: "fake-model", llmUrl: "http://llm.test/v1", llmOnline: true });
    expect(seen.sessions).toEqual([]);
    expect(seen.transcript).toBeNull();

    d.llm.reply({ text: ["Hi", " there"] });
    let id = "";
    await act(async () => {
      id = await seen.client!.create({ cwd: home.project, inPlace: true, prompt: "hello" });
      await seen.client!.open(id);
    });
    await until(() => seen.sessions!.some((s) => s.id === id && s.status === "done"), "done");
    await until(() => seen.transcript?.messages.length === 2, "transcript");
    expect(seen.transcript).toMatchObject({ sessionId: id, status: "ready", streaming: null });
    expect(seen.transcript!.messages[1]).toMatchObject({ role: "assistant", text: "Hi there" });

    let reqId: string | null = null;
    act(() => void (reqId = seen.client!.prompt(id, " ")));
    await until(() => seen.errors!.length === 1, "error");
    // The error names the request `prompt` returned (POLISH-084).
    expect(reqId).toBeString();
    expect(seen.errors![0]).toMatchObject({ error: { code: "text_required" }, command: "prompt", sessionId: id, reqId: reqId! });
  });

  test("useSession picks one session and does not re-render for unrelated changes", async () => {
    const client = new DaemonClient({ port: d.port, token: TEST_TOKEN });
    const seen: Partial<Seen> = {};
    // Only useSession: a probe that reads nothing else.
    const one: { session?: ReturnType<typeof useSession>; renders: number } = { renders: 0 };
    function OneSession({ id }: { id: string }): ReactNode {
      one.session = useSession(id);
      one.renders++;
      return null;
    }
    await render(createElement(DaemonProvider, { client }, createElement(Probe, { seen })));
    await until(() => seen.connection?.status === "connected", "connected");
    let id = "";
    await act(async () => {
      id = await client.create({ cwd: home.project, inPlace: true, prompt: "x" });
    });
    await until(() => seen.sessions!.some((s) => s.id === id && s.status === "done"), "done");

    await act(async () => {
      renderer!.update(
        createElement(
          DaemonProvider,
          { client },
          createElement(Probe, { seen, sessionId: id }),
          createElement(OneSession, { id }),
        ),
      );
    });
    expect(seen.session).toMatchObject({ id, status: "done" });
    expect(one.session).toBe(seen.session);
    const renders = one.renders;
    // Opening a transcript changes the state, but not this session.
    await act(async () => {
      await client.open(id);
    });
    expect(one.renders).toBe(renders);
  });

  test("a wrong token shows offline auth_failed; unmount stops the client", async () => {
    const seen: Partial<Seen> = {};
    await render(createElement(DaemonProvider, { port: d.port, token: "wrong" }, createElement(Probe, { seen })));
    await until(() => seen.connection?.status === "offline", "offline");
    expect(seen.connection).toEqual({ status: "offline", reason: "auth_failed" });

    const client = seen.client!;
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(client.getState().connection).toEqual({ status: "offline", reason: "stopped" });
  });

  test("works under StrictMode (mount, unmount, mount) and reconnects for a new token", async () => {
    const seen: Partial<Seen> = {};
    const tree = (token: string) =>
      createElement(StrictMode, null, createElement(DaemonProvider, { port: d.port, token }, createElement(Probe, { seen })));
    await render(tree("wrong"));
    await until(() => seen.connection?.status === "offline", "offline");
    const first = seen.client!;

    await act(async () => renderer!.update(tree(TEST_TOKEN)));
    await until(() => seen.connection?.status === "connected", "connected with the new token");
    expect(seen.client).not.toBe(first);
    expect(first.getState().connection).toEqual({ status: "offline", reason: "stopped" });
  });

  test("useModels follows the model server; rename shows in useSession", async () => {
    const fake = startFakeModelsServer([{ id: "m1", context_length: 1024 }]);
    const d2 = await startDaemon(home, 0, undefined, { llmUrl: fake.url, modelPollMs: 60_000 });
    try {
      const seen: Partial<Seen> = {};
      await render(createElement(DaemonProvider, { port: d2.port, token: TEST_TOKEN }, createElement(Probe, { seen })));
      await until(() => seen.connection?.status === "connected", "connected");
      expect(seen.models).toMatchObject({ llmOnline: true, models: [{ id: "m1" }] });

      await fake.down();
      await act(async () => {
        await seen.client!.refreshModels();
      });
      expect(seen.models).toMatchObject({ llmOnline: false, models: [] });

      let id = "";
      await act(async () => {
        id = await seen.client!.create({ cwd: home.project, inPlace: true, prompt: "x", model: "m1" });
      });
      await act(async () => renderer!.update(createElement(DaemonProvider, { port: d2.port, token: TEST_TOKEN }, createElement(Probe, { seen, sessionId: id }))));
      // The server is down: the session waits for it (SPEC 4.4) and starts once it is back.
      await until(() => seen.session?.queueReason?.code === "connection_offline", "waits for the server");
      fake.up();
      await act(async () => {
        await seen.client!.refreshModels();
      });
      await until(() => seen.sessions!.some((s) => s.id === id && s.status === "done"), "done");
      await act(async () => {
        await seen.client!.rename(id, "Renamed");
      });
      expect(seen.session?.title).toBe("Renamed");
      await act(async () => renderer!.unmount());
      renderer = undefined;
    } finally {
      await d2.stop();
      await fake.stop();
    }
  });

  test("hooks outside the provider throw", () => {
    function Bare(): ReactNode {
      useConnection();
      return null;
    }
    const origError = console.error;
    console.error = () => {};
    try {
      expect(() => act(() => void create(createElement(Bare)))).toThrow("inside <DaemonProvider>");
    } finally {
      console.error = origError;
    }
  });
});

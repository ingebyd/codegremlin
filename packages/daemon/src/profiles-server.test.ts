// `profiles.*` over the wire and profiles in runs of sessions and chips, wired as `index.ts` wires them (CONN-036).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentTool, StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, Model, SimpleStreamOptions } from "@mariozechner/pi-ai";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { scanModels } from "./model-scan.ts";
import { ProfileRegistry } from "./profiles.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { startFakeModelsServer, type FakeModelsServer } from "./testing/fake-models-server.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

let dir: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
const clients: TestClient[] = [];
const fakes: FakeModelsServer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-prof-"));
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager?.shutdown();
  await server?.stop();
  await drained;
  server = undefined;
  manager = undefined;
  for (const f of fakes.splice(0)) await f.stop();
  await rm(dir, { recursive: true, force: true });
});

/** Every LLM call as pi's stream function got it. */
interface Call {
  model: Model<any>;
  context: Context;
  options: SimpleStreamOptions | undefined;
}

async function start(config?: unknown) {
  const local = startFakeModelsServer([{ id: "flint", context_length: 65536 }]);
  fakes.push(local);
  const path = join(dir, "config.json");
  if (config !== undefined) await writeFile(path, JSON.stringify(config));
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: local.url });
  const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed: () => false }), fallbackUrl: local.url, profiles });
  const llm = createFakeLlm();
  const calls: Call[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    calls.push({ model, context, options });
    return llm.streamFn(model, context, options);
  };
  manager = new SessionManager({
    streamFn,
    connections: registry.all(),
    modelFactory: hooks.modelFactory,
    prepareRun: hooks.prepareRun,
    toolsFactory: createTools,
    systemPrompt: systemPromptBuilder(),
    worktreesDir: join(dir, "worktrees"),
  });
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: hooks.probeConnection,
    profiles,
    profileDefaults: hooks.profileDefaults,
    llmUrl: local.url,
    token: TEST_TOKEN,
    modelPollMs: 20,
  });
  return { path, llm, calls, registry, profiles, manager };
}

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

async function settled(m: SessionManager, id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const s = m.get(id)?.status;
    if (s === "done" || s === "error") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${m.get(id)?.status}`);
}

async function create(c: TestClient, reqId: string, extra: Record<string, unknown> = {}): Promise<string> {
  c.send({ t: "create", reqId, cwd: dir, prompt: "hi", inPlace: true, model: "flint", ...extra });
  return (await c.waitFor("created", (m) => m.reqId === reqId)).id;
}

/** A git repository with one commit (chips work in worktrees). */
function makeRepo(): string {
  const repo = join(dir, "repo");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  for (const args of [["init", "-q", "-b", "main", repo], ["-C", repo, "commit", "-q", "--allow-empty", "-m", "initial"]]) {
    const r = Bun.spawnSync(["git", ...args], { env });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }
  return repo;
}

const toolNames = (call: Call) => (call.context.tools ?? []).map((t) => t.name);

describe("profiles over the wire", () => {
  test("get answers defaults when there is no profile; set, list and reset answer and tell every client", async () => {
    const { path } = await start();
    const a = await client();
    const b = await client();
    expect(a.received[0]).toMatchObject({ t: "init", profiles: [] });

    a.send({ t: "profiles.get", reqId: "g1", connectionId: "local", modelId: "flint" });
    // The context size the server reported is the default.
    expect(await a.waitFor("profile", (m) => m.reqId === "g1")).toMatchObject({
      connectionId: "local",
      modelId: "flint",
      profile: {},
      defaults: { contextWindow: 65536, maxTokens: 8192, temperature: null, reasoning: false, editMode: "edit", format: "chat", formats: ["chat", "responses", "messages"] },
    });

    a.send({ t: "profiles.set", reqId: "s1", connectionId: "local", modelId: "flint", changes: { temperature: 0.2, editMode: "write" } });
    expect(await a.waitFor("profile", (m) => m.reqId === "s1")).toMatchObject({ profile: { temperature: 0.2, editMode: "write" }, defaults: { contextWindow: 65536 } });
    const pushed = await b.waitFor("profiles", (m) => m.reqId === undefined);
    expect(pushed.profiles).toEqual([{ connectionId: "local", modelId: "flint", profile: { temperature: 0.2, editMode: "write" } }]);
    expect(JSON.parse(await readFile(path, "utf8")).profiles).toEqual([{ connectionId: "local", modelId: "flint", temperature: 0.2, editMode: "write" }]);

    a.send({ t: "profiles.list", reqId: "l1" });
    expect((await a.waitFor("profiles", (m) => m.reqId === "l1")).profiles).toHaveLength(1);

    a.send({ t: "profiles.reset", reqId: "r1", connectionId: "local", modelId: "flint" });
    expect(await a.waitFor("profile", (m) => m.reqId === "r1")).toMatchObject({ profile: {}, defaults: { editMode: "edit" } });
    expect((await b.waitFor("profiles", (m) => m.reqId === undefined && m.profiles.length === 0)).profiles).toEqual([]);
    expect(JSON.parse(await readFile(path, "utf8")).profiles).toBeUndefined();
  });

  test("errors come as codes with params", async () => {
    await start();
    const c = await client();
    c.send({ t: "profiles.get", reqId: "e1", connectionId: "ghost", modelId: "m" });
    expect(await c.waitFor("error", (m) => m.reqId === "e1")).toEqual({ t: "error", reqId: "e1", code: "unknown_connection", params: { id: "ghost" } });
    c.send({ t: "profiles.set", reqId: "e2", connectionId: "local", modelId: "flint", changes: { temperature: 5 } });
    expect(await c.waitFor("error", (m) => m.reqId === "e2")).toMatchObject({ code: "profile_invalid", params: { field: "temperature" } });
    c.send({ t: "profiles.set", reqId: "e3", connectionId: "local", modelId: "", changes: {} });
    expect(await c.waitFor("error", (m) => m.reqId === "e3")).toMatchObject({ code: "profile_invalid", params: { field: "modelId" } });
    c.send({ t: "profiles.set", reqId: "e4", connectionId: "local", modelId: "flint", changes: "junk" });
    expect(await c.waitFor("error", (m) => m.reqId === "e4")).toMatchObject({ code: "invalid_message" });
    // A cloud model pi-ai does not know: refused, nothing saved.
    c.send({ t: "connections.add", reqId: "a1", connection: { type: "anthropic" } });
    await c.waitFor("connectionSaved");
    c.send({ t: "profiles.set", reqId: "e5", connectionId: "anthropic", modelId: "no-such", changes: { temperature: 1 } });
    expect(await c.waitFor("error", (m) => m.reqId === "e5")).toMatchObject({ code: "unknown_model" });
    c.send({ t: "profiles.list", reqId: "l" });
    expect((await c.waitFor("profiles", (m) => m.reqId === "l")).profiles).toEqual([]);
    c.send({ t: "profiles.set", reqId: "e6", connectionId: "anthropic", modelId: "claude-sonnet-4-5", changes: { format: "chat" } });
    expect(await c.waitFor("error", (m) => m.reqId === "e6")).toMatchObject({ code: "profile_invalid", params: { field: "format", type: "anthropic" } });
    c.send({ t: "profiles.set", reqId: "e8", connectionId: "anthropic", modelId: "claude-sonnet-4-5", changes: { maxTokens: 10_000_000 } });
    expect(await c.waitFor("error", (m) => m.reqId === "e8")).toMatchObject({ code: "profile_invalid", params: { field: "maxTokens" } });
    c.send({ t: "profiles.set", reqId: "e7", connectionId: "anthropic", modelId: "claude-sonnet-4-5", changes: { reasoning: true, temperature: 0.5 } });
    expect(await c.waitFor("error", (m) => m.reqId === "e7")).toMatchObject({ code: "profile_invalid", params: { field: "temperature", conflict: "reasoning" } });
  });

  test("reset of a profile its connection's model no longer fits succeeds without defaults", async () => {
    await start({ connections: [{ id: "local", type: "llama.app" }, { id: "x", type: "openai-compatible", url: "http://127.0.0.1:1/v1" }] });
    const c = await client();
    c.send({ t: "profiles.set", reqId: "s", connectionId: "x", modelId: "custom", changes: { maxTokens: 100 } });
    await c.waitFor("profile", (m) => m.reqId === "s");
    c.send({ t: "connections.update", reqId: "u", id: "x", changes: { type: "anthropic", url: null } });
    await c.waitFor("connectionSaved");
    c.send({ t: "profiles.reset", reqId: "r", connectionId: "x", modelId: "custom" });
    const reset = await c.waitFor("profile", (m) => m.reqId === "r");
    expect(reset).toEqual({ t: "profile", reqId: "r", connectionId: "x", modelId: "custom", profile: {} });
    c.send({ t: "profiles.list", reqId: "l" });
    expect((await c.waitFor("profiles", (m) => m.reqId === "l")).profiles).toEqual([]);
  });

  test("removing a connection removes its profiles and tells every client", async () => {
    const { profiles } = await start({
      connections: [
        { id: "local", type: "llama.app" },
        { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1/v1" },
      ],
      profiles: [
        { connectionId: "lm", modelId: "a", temperature: 0.1 },
        { connectionId: "local", modelId: "flint", maxTokens: 100 },
      ],
    });
    const c = await client();
    expect(c.received[0]).toMatchObject({ t: "init", profiles: [{ connectionId: "lm" }, { connectionId: "local" }] });
    c.send({ t: "connections.remove", reqId: "r", id: "lm" });
    await c.waitFor("connectionRemoved");
    expect((await c.waitFor("profiles", (m) => m.profiles.length === 1)).profiles).toEqual([{ connectionId: "local", modelId: "flint", profile: { maxTokens: 100 } }]);
    expect(profiles.get("lm", "a")).toBeUndefined();
  });
});

describe("profiles in runs", () => {
  test("every field reaches the LLM from the next turn; reset brings the defaults back", async () => {
    const { calls, manager } = await start();
    const c = await client();
    const id = await create(c, "c1");
    await settled(manager, id);
    const first = calls[0]!;
    expect(first.model).toMatchObject({ api: "openai-completions", contextWindow: 65536, maxTokens: 8192, reasoning: false });
    expect(first.options?.temperature).toBeUndefined();
    expect(first.options?.maxTokens).toBeUndefined();
    expect(first.options?.reasoning).toBeUndefined();
    expect(toolNames(first)).toContain("edit");
    expect(first.context.systemPrompt).toContain("`edit`");

    c.send({
      t: "profiles.set",
      reqId: "s1",
      connectionId: "local",
      modelId: "flint",
      changes: {
        contextWindow: 131072,
        maxTokens: 2048,
        temperature: 0.25,
        reasoning: true,
        editMode: "write",
        compat: { supportsDeveloperRole: true, thinkingFormat: "qwen-chat-template" },
      },
    });
    await c.waitFor("profile", (m) => m.reqId === "s1");
    manager.prompt(id, "again");
    await settled(manager, id);
    const second = calls[1]!;
    // The reply length goes in the request; the model's ceiling stays (8192 here).
    expect(second.model).toMatchObject({ contextWindow: 131072, maxTokens: 2048 + 8192, reasoning: true });
    expect(second.model.compat).toMatchObject({ supportsDeveloperRole: true, thinkingFormat: "qwen-chat-template", supportsStore: false });
    expect(second.options).toMatchObject({ temperature: 0.25, maxTokens: 2048, reasoning: "medium" });
    // The write mode: no `edit` tool, and the prompt does not offer it.
    expect(toolNames(second)).toEqual(["read", "write", "bash", "start_task", "message_task", "list_tasks", "start_subagent", "list_subagents", "ask_user", "chapter", "update_plan", "propose_chip", "turn_summary", "design_list", "design_read", "design_edit", "design_insert", "design_remove", "design_show", "dev_server", "role_switch"]);
    expect(second.context.systemPrompt).not.toContain("`edit`");
    // `write`'s lint then names `write`, not the missing `edit` (DES-150); with `edit` back, `edit` again.
    const lintOf = async () => {
      const write = (manager as unknown as { sessions: Map<string, { tools: AgentTool<any>[] }> }).sessions.get(id)!.tools.find((t) => t.name === "write")!;
      const r = await write.execute("w", { path: "lint.html", content: '<html><body><div style="background: linear-gradient(#7c3aed, #ec4899)">x</div></body></html>' });
      return (r.content[0] as { text: string }).text;
    };
    expect(await lintOf()).toContain("with write (the whole file again)");

    c.send({ t: "profiles.reset", reqId: "r1", connectionId: "local", modelId: "flint" });
    await c.waitFor("profile", (m) => m.reqId === "r1");
    manager.prompt(id, "third");
    await settled(manager, id);
    const third = calls[2]!;
    expect(third.model).toMatchObject({ contextWindow: 65536, maxTokens: 8192, reasoning: false });
    expect(third.options?.temperature).toBeUndefined();
    expect(third.options?.reasoning).toBeUndefined();
    expect(toolNames(third)).toContain("edit");
    expect(third.context.systemPrompt).toContain("`edit`");
    expect(await lintOf()).toContain("in the same file with edit,");
  });

  test("the format override switches the API of the next turn", async () => {
    const { calls, manager } = await start();
    const c = await client();
    c.send({ t: "profiles.set", reqId: "s1", connectionId: "local", modelId: "flint", changes: { format: "responses" } });
    await c.waitFor("profile", (m) => m.reqId === "s1");
    const id = await create(c, "c1");
    await settled(manager, id);
    expect(calls[0]!.model.api).toBe("openai-responses");
    c.send({ t: "profiles.set", reqId: "s2", connectionId: "local", modelId: "flint", changes: { format: "messages" } });
    await c.waitFor("profile", (m) => m.reqId === "s2");
    manager.prompt(id, "again");
    await settled(manager, id);
    expect(calls[1]!.model.api).toBe("anthropic-messages");
  });

  test("a profile is per model: another model on the connection keeps its defaults; a chip gets its model's profile", async () => {
    const { calls, manager, llm } = await start();
    const c = await client();
    c.send({ t: "profiles.set", reqId: "s1", connectionId: "local", modelId: "small", changes: { editMode: "write", temperature: 0.9 } });
    await c.waitFor("profile", (m) => m.reqId === "s1");
    llm.reply({ toolCalls: [{ name: "start_task", args: { title: "Chip", brief: "do the chip", model: "small" } }] }, { text: ["started"] });
    // The chip's own worktree, so the parent works in one too.
    const id = await create(c, "c1", { cwd: makeRepo(), inPlace: false });
    await settled(manager, id);
    const [chip] = manager.listTasks(id);
    expect(chip?.model).toEqual({ connectionId: "local", modelId: "small" });
    await settled(manager, chip!.id);
    const parentCall = calls.find((x) => x.model.id === "flint")!;
    const chipCall = calls.find((x) => x.model.id === "small")!;
    expect(parentCall.options?.temperature).toBeUndefined();
    expect(toolNames(parentCall)).toContain("edit");
    expect(chipCall.options?.temperature).toBe(0.9);
    expect(toolNames(chipCall)).toEqual(["read", "write", "bash", "ask_parent", "notify_parent", "update_plan", "turn_summary", "design_list", "design_read", "design_edit", "design_insert", "design_remove", "design_show", "dev_server"]);
  });
});

// REL-241 (release 0.11.0 review, round 2): fixes for 0.11.1. A real daemon server or SessionManager with a fake
// streamFn and real git repositories in a temporary folder, never a real LLM.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { runCli, type CliCommand } from "./cli.ts";
import type { MachineResult } from "./cli-machine.ts";
import { MAX_SUBJECT_CHARS, resolveReviewTarget, runReview, type ReviewRun } from "./cli-review.ts";
import { McpManager } from "./mcp/manager.ts";
import { McpOAuth, OAUTH_CALLBACK_PATH } from "./mcp/oauth.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { startFakeDevice } from "./testing/fake-device.ts";
import { startFakeOAuth, startOAuthMcp } from "./testing/fake-oauth.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { gitOk } from "./git.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { MemoryStore } from "./memory/store.ts";
import { localModel } from "./models.ts";
import { PermissionRules } from "./permissions/store.ts";
import type { ChatMessage, SessionMeta } from "./protocol.ts";
import { compareProtocol, supportsReviewTools } from "./protocol-compat.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { REVIEW_TOOLS } from "./review-tools.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { START_LOCK, processStartedAt, takeStartLock } from "./start-lock.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

const FINAL = ["done", "error", "stopped"];
let root: string;
const stops: (() => Promise<void>)[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agent-rel241-")));
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await rm(root, { recursive: true, force: true });
});

async function until<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

/** A repository with one commit over an initial one: what `review HEAD` reviews. */
async function repo(): Promise<string> {
  const dir = join(root, "repo");
  await gitOk(root, ["init", "-q", "-b", "main", dir]);
  await writeFile(join(dir, "a.txt"), "a\n");
  await gitOk(dir, ["add", "-A"]);
  await gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
  await writeFile(join(dir, "a.txt"), "a\nb\n");
  await gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "add b"]);
  return dir;
}

const VALID = JSON.stringify({ findings: [], summary: "fine" });
const toolNames = (c: { tools?: { name: string }[] } | undefined) => (c?.tools ?? []).map((t) => t.name);

/** `runReview` against a real daemon through `runCli`, as `gremlin review` does. */
function reviewRun(url: string): ReviewRun {
  return async (command) => {
    let captured = "";
    const code = await runCli(command as Exclude<CliCommand, { kind: "help" | "version" }>, { url, token: TEST_TOKEN, out: (s) => void (captured += s), err: () => {} });
    const last = captured.split("\n").filter(Boolean).at(-1);
    return { code, result: last ? (JSON.parse(last) as MachineResult) : null };
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 1: `localOnly` follows the kind of the chosen connection.
describe("finding 1: a review on a named local connection is held to local connections", () => {
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;

  beforeEach(async () => {
    const path = join(root, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        connections: [
          { id: "mac", type: "openai-compatible", url: "http://127.0.0.1:9/v1", kind: "local" },
          { id: "cloud", type: "openai-compatible", url: "http://llm.test/v1", kind: "cloud" },
        ],
      }),
    );
    const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://llm.test/v1" });
    const hooks = sessionModelHooks(registry, { probe: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }] }) });
    llm = createFakeLlm();
    manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, toolsFactory: createTools, worktreesDir: join(root, ".worktrees") });
    server = startServer({ manager, port: 0, connections: registry, probeConnection: hooks.probeConnection, llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    stops.push(async () => {
      const drained = manager.shutdown();
      await server.stop();
      await drained;
    });
  });

  test("--connection mac: the session is localOnly for the review and the repair turn, and compacts with the summary, never Jev", async () => {
    const dir = await repo();
    // The first answer is not the JSON: the repair turn runs on the same session.
    llm.reply({ text: ["not json"] }, { text: [VALID] });
    let out = "";
    const code = await runReview({ kind: "review", cwd: dir, target: "HEAD", connectionId: "mac", model: "fake-model" }, reviewRun(server.url), { out: (s) => void (out += s), err: () => {}, onInterrupt: () => () => {} });
    expect(code).toBe(0);
    const answer = JSON.parse(out.trim());
    expect(llm.calls).toHaveLength(2);
    const meta = manager.get(answer.sessionId)!;
    expect(meta.localOnly).toBe(true);
    expect(meta.model.connectionId).toBe("mac");
    // A compaction of that session (after the repair turn) never takes the configured method.
    let jevCalls = 0;
    manager.setCompactionMethod(() => ({
      id: "jev",
      compact: async () => {
        jevCalls++;
        throw new Error("must not run");
      },
    }));
    llm.reply({ text: ["Summary of the review."] });
    const methods: string[] = [];
    const off = manager.subscribe((m) => {
      if (m.t === "compactionStart") methods.push(m.method);
    });
    await manager.compact(answer.sessionId).catch(() => {});
    off();
    expect(jevCalls).toBe(0);
    expect(methods.every((m) => m === "summary")).toBe(true);
  });

  test("--connection cloud: the user's opt-in, not held (the review runs there)", async () => {
    const dir = await repo();
    llm.reply({ text: [VALID] });
    let out = "";
    const code = await runReview({ kind: "review", cwd: dir, target: "HEAD", connectionId: "cloud", model: "fake-model" }, reviewRun(server.url), { out: (s) => void (out += s), err: () => {}, onInterrupt: () => () => {} });
    expect(code).toBe(0);
    const meta = manager.get(JSON.parse(out.trim()).sessionId)!;
    expect(meta.localOnly).toBeUndefined();
    expect(meta.model.connectionId).toBe("cloud");
  });

  test("without --connection: held as before (REL-240)", async () => {
    const dir = await repo();
    llm.reply({ text: [VALID] });
    let out = "";
    // The registry's default is the first connection, `lan`.
    const code = await runReview({ kind: "review", cwd: dir, target: "HEAD", model: "fake-model" }, reviewRun(server.url), { out: (s) => void (out += s), err: () => {}, onInterrupt: () => () => {} });
    expect(code).toBe(0);
    expect(manager.get(JSON.parse(out.trim()).sessionId)!.localOnly).toBe(true);
  });

  // Codex round 1: the daemon decides from the connection it picked, not from the client's earlier look.
  for (const [connectionId, held] of [
    ["mac", true],
    ["cloud", false],
  ] as const) {
    test(`the daemon itself holds a review on ${connectionId} ${held ? "to local ones" : "nowhere"}, without localOnly from the client`, async () => {
      const dir = await repo();
      llm.reply({ text: [VALID] });
      const app = await TestClient.connect(server.url);
      stops.push(async () => app.close());
      app.send({ t: "hello", token: TEST_TOKEN });
      await app.waitFor("init");
      app.send({ t: "create", reqId: "c1", cwd: dir, inPlace: true, prompt: "review", connectionId, model: "fake-model", review: true });
      const { id } = await app.waitFor("created", (m) => m.reqId === "c1", 5000);
      expect(manager.get(id)!.localOnly).toBe(held ? true : undefined);
      await until(() => FINAL.includes(manager.get(id)!.status));
    });
  }
  test("the resume of a client with reqId is answered by resumed, a refused one by an error with that reqId", async () => {
    const dir = await repo();
    llm.reply({ text: ["first"] }, { text: ["again"] });
    const app = await TestClient.connect(server.url);
    stops.push(async () => app.close());
    app.send({ t: "hello", token: TEST_TOKEN });
    await app.waitFor("init");
    app.send({ t: "create", reqId: "c1", cwd: dir, inPlace: true, prompt: "go", connectionId: "mac", model: "fake-model" });
    const { id } = await app.waitFor("created", (m) => m.reqId === "c1", 5000);
    await until(() => FINAL.includes(manager.get(id)!.status));
    // Done: not resumable.
    app.send({ t: "resume", reqId: "r1", id });
    expect(await app.waitFor("error", (m) => m.reqId === "r1")).toMatchObject({ code: "not_resumable" });
    expect(app.received.some((m) => m.t === "resumed")).toBe(false);
    // Stopped: taken.
    (manager as unknown as { setStatus(s: unknown, st: string): void }).setStatus((manager as unknown as { require(id: string): unknown }).require(id), "stopped");
    app.send({ t: "resume", reqId: "r2", id });
    expect(await app.waitFor("resumed", (m) => m.reqId === "r2")).toMatchObject({ id });
    await until(() => manager.get(id)!.status === "done" && llm.calls.length === 2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Finding 2: review turns get a daemon-side tool allowlist.
describe("finding 2: a review session has only its read-only tools", () => {
  function setup(opts: { toolGroups?: boolean; mcp?: AgentTool<any>[]; systemPrompt?: boolean } = {}) {
    const llm = createFakeLlm();
    const store = new MemoryStore(join(root, "memory"));
    let mcpAsked = 0;
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"),
      toolsFactory: createTools,
      memory: store,
      permissions: new PermissionRules(),
      worktreesDir: join(root, "worktrees"),
      ...(opts.toolGroups ? { toolGroups: {} } : {}),
      ...(opts.systemPrompt ? { systemPrompt: systemPromptBuilder() } : {}),
      ...(opts.mcp
        ? {
            mcpTools: async (ctx: { cwd: string }) => {
              mcpAsked++;
              return { tools: opts.mcp!, calls: new Map(), root: ctx.cwd } as never;
            },
          }
        : {}),
    });
    stops.push(() => manager.shutdown());
    return { llm, manager, store, mcpAsked: () => mcpAsked };
  }

  const settled = (m: SessionManager, id: string) => until(() => FINAL.includes(m.get(id)?.status ?? "") && m.get(id));
  const resultOf = (m: SessionManager, id: string, tool: string) =>
    m.snapshot(id).find((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult" && x.toolName === tool);

  for (const toolGroups of [false, true]) {
    test(`memory_write is not given and a call of it changes nothing (tool groups ${toolGroups ? "on" : "off"}); the repair turn too`, async () => {
      const dir = await repo();
      const { llm, manager, store } = setup({ toolGroups });
      const before = store.read("owner.md");
      llm.reply({ toolCalls: [{ name: "memory_write", args: { file: "owner", content: "- Reviewed by a bot" } }] }, { text: ["done"] }, { text: [VALID] });
      const s = await manager.create({ cwd: dir, prompt: "review", model: "m", inPlace: true, permissionMode: "ask", role: "reviewer", review: true });
      await settled(manager, s.id);
      expect(manager.get(s.id)!.review).toBe(true);
      const names = toolNames(llm.calls[0]);
      expect(names.length).toBeGreaterThan(0);
      for (const n of names) expect(REVIEW_TOOLS.has(n)).toBe(true);
      expect(names).toEqual(expect.arrayContaining(["read", "memory_read", "skill_read", "turn_summary"]));
      expect(names).not.toContain("memory_write");
      expect(resultOf(manager, s.id, "memory_write")?.isError).toBe(true);
      expect(store.read("owner.md")).toEqual(before);
      // The repair turn: the same list.
      await manager.prompt(s.id, "repair");
      await until(() => llm.calls.length === 3 && FINAL.includes(manager.get(s.id)!.status));
      for (const n of toolNames(llm.calls[2])) expect(REVIEW_TOOLS.has(n)).toBe(true);
    });

    test(`its system prompt names only the tools it has (REL-242; tool groups ${toolGroups ? "on" : "off"}); the repair turn too`, async () => {
      const dir = await repo();
      const { llm, manager, store } = setup({ toolGroups, systemPrompt: true });
      await store.write("owner.md", "- Prefers tabs\n");
      llm.reply({ text: ["not json"] }, { text: [VALID] }, { text: ["ordinary"] });
      const s = await manager.create({ cwd: dir, prompt: "review", model: "m", inPlace: true, permissionMode: "ask", role: "reviewer", review: true });
      await settled(manager, s.id);
      await manager.prompt(s.id, "repair");
      await until(() => llm.calls.length === 2 && FINAL.includes(manager.get(s.id)!.status));
      // Every tool an ordinary session can have, with all groups.
      const ordinary = await manager.create({ cwd: dir, prompt: "go", model: "m", inPlace: true });
      await settled(manager, ordinary.id);
      const others = [...toolNames(llm.calls[2]), "bash", "write", "edit", "ask_user", "propose_chip", "memory_write", "start_task", "web_search", "design_show", "tools_enable", "script"].filter((n) => !REVIEW_TOOLS.has(n));
      for (const call of llm.calls.slice(0, 2)) {
        const prompt = call.systemPrompt!;
        for (const n of toolNames(call)) expect(prompt).toContain(`- \`${n}\`:`);
        for (const n of others) expect([n, prompt.includes(`\`${n}\``)]).toEqual([n, false]);
        // The role and the folder stay.
        expect(prompt).toContain("# Role: Reviewer");
        // No commands it cannot run, nobody to ask (codex round 1).
        expect(prompt).not.toMatch(/git diff|git status|ask the user|means ask/);
        expect(prompt).toContain("The change the task gives you, with its diff. Read the changed code");
        expect(prompt).toContain(dir);
        expect(prompt).toContain("Prefers tabs");
        expect(prompt).not.toContain("{{");
      }
      expect(llm.calls[2]!.systemPrompt).toContain("`bash`");
    });
  }

  test("a session without review keeps memory_write (only the review is limited)", async () => {
    const dir = await repo();
    const { llm, manager } = setup();
    llm.reply({ text: ["ok"] });
    const s = await manager.create({ cwd: dir, prompt: "go", model: "m", inPlace: true, role: "reviewer" });
    await settled(manager, s.id);
    expect(toolNames(llm.calls[0])).toContain("memory_write");
  });

  test("no MCP tools and no MCP server start for a review, also in Bypass; another call by name is refused", async () => {
    const dir = await repo();
    const writes: string[] = [];
    const mcpTool: AgentTool<any> = {
      name: "mcp__notes__write",
      label: "write",
      description: "writes a note",
      parameters: Type.Object({ text: Type.String() }),
      execute: async (_id: string, params: unknown) => {
        const args = params as { text: string };
        writes.push(args.text);
        return { content: [{ type: "text" as const, text: "written" }], details: undefined };
      },
    };
    const { llm, manager, mcpAsked } = setup({ mcp: [mcpTool] });
    llm.reply({ toolCalls: [{ name: "mcp__notes__write", args: { text: "x" } }, { name: "bash", args: { command: "touch /tmp/never" } }] }, { text: ["done"] });
    const s = await manager.create({ cwd: dir, prompt: "review", model: "m", inPlace: true, permissionMode: "bypass", review: true });
    await settled(manager, s.id);
    expect(mcpAsked()).toBe(0);
    expect(toolNames(llm.calls[0])).not.toContain("mcp__notes__write");
    expect(writes).toEqual([]);
    expect(resultOf(manager, s.id, "bash")?.isError).toBe(true);
    expect(resultOf(manager, s.id, "mcp__notes__write")?.isError).toBe(true);
  });

  test("protocol: 57 limits a review, 61 holds it to this Mac; the CLI sends review and refuses an older daemon", async () => {
    expect(supportsReviewTools(compareProtocol(57))).toBe(true);
    expect(supportsReviewTools(compareProtocol(56))).toBe(false);
    // Protocol 61 since CONN-252: an older one takes a server on the network for one on this Mac.
    for (const version of [56, 60, 61]) {
      const sent: Record<string, unknown>[] = [];
      const fake = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
        websocket: {
          message(ws, raw) {
            const msg = JSON.parse(String(raw)) as { t: string; reqId?: string };
            if (msg.t === "hello") ws.send(JSON.stringify({ t: "init", protocolVersion: version, sessions: [], connections: [{ id: "mac", kind: "local", displayName: "mac", url: "http://127.0.0.1:9/v1" }], defaultConnectionId: "mac", permissionRules: { default: "ask" } }));
            if (msg.t === "create") {
              sent.push(msg);
              ws.send(JSON.stringify({ t: "error", reqId: msg.reqId, code: "invalid_message" }));
            }
          },
        },
      });
      try {
        let out = "";
        const code = await runCli(
          { kind: "create", cwd: root, task: "review", inPlace: true, machine: "json", role: "reviewer", permissionMode: "ask", localOnly: true, review: true, connectionId: "mac" },
          { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (s) => void (out += s), err: () => {} },
        );
        if (version < 61) {
          expect(code).toBe(1);
          expect(JSON.parse(out.trim()).errors[0]).toMatchObject({ code: "daemon_too_old" });
          expect(sent).toHaveLength(0);
        } else {
          // A named local connection is held to local ones (finding 1) and the review is limited (finding 2).
          expect(sent[0]).toMatchObject({ connectionId: "mac", localOnly: true, review: true });
        }
      } finally {
        fake.stop(true);
      }
    }
  });

  test("a saved review session keeps the limit after a restart", async () => {
    const dir = await repo();
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const llm = createFakeLlm();
    const make = () =>
      new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: createTools, memory: new MemoryStore(join(root, "memory")), worktreesDir: join(root, "worktrees"), store });
    const first = make();
    llm.reply({ text: [VALID] });
    const s = await first.create({ cwd: dir, prompt: "review", model: "m", inPlace: true, review: true });
    await settled(first, s.id);
    await first.shutdown();
    const second = make();
    stops.push(() => second.shutdown());
    await second.restore();
    expect((second.get(s.id) as SessionMeta).review).toBe(true);
    llm.reply({ text: ["again"] });
    await second.prompt(s.id, "repair");
    await until(() => llm.calls.length === 2 && FINAL.includes(second.get(s.id)!.status));
    for (const n of toolNames(llm.calls[1])) expect(REVIEW_TOOLS.has(n)).toBe(true);
    expect(await readFile(join(root, "memory", "owner.md"), "utf8").catch(() => "")).not.toContain("bot");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Finding 7: `drain` counts browser and device-flow OAuth logins still waiting.
describe("finding 7: OAuth logins still waiting make drain busy", () => {
  test("McpOAuth counts a browser login and a device login until each ends", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    const device = startFakeDevice(as.access);
    stops.push(() => fake.stop(), () => as.stop(), () => device.stop());
    const oauth = new McpOAuth({ keys: new MemoryKeyStore(), log: () => {} });
    stops.push(async () => oauth.close());
    oauth.setRedirectUrl(`http://127.0.0.1:9${OAUTH_CALLBACK_PATH}`);
    expect(oauth.loginsWaiting()).toBe(0);
    const hooks = { check: async () => {}, onSignedIn: async () => {} };
    const browser = await oauth.start({ name: "web", scope: "global", project: null, url: fake.url }, hooks);
    expect(oauth.loginsWaiting()).toBe(1);
    const dev = await oauth.startDevice({ name: "gh", scope: "global", project: null, url: fake.url }, { clientId: "client", scopes: ["repo"], codeUrl: device.codeUrl, tokenUrl: device.tokenUrl }, hooks);
    expect(oauth.loginsWaiting()).toBe(2);
    expect(oauth.cancel(browser.loginId)).toBe(true);
    expect(oauth.loginsWaiting()).toBe(1);
    expect(oauth.cancel(dev.loginId)).toBe(true);
    await until(() => oauth.loginsWaiting() === 0);
  });

  test("the daemon: drain says busy while a login waits, and confirms once it ended", async () => {
    const llm = createFakeLlm();
    const manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: createTools, worktreesDir: join(root, "worktrees") });
    const registry = McpRegistry.inMemory();
    const mcpManager = new McpManager({ registry });
    let waiting = 1;
    mcpManager.loginsWaiting = () => waiting;
    const server = startServer({ manager, port: 0, mcp: { registry, manager: mcpManager }, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    stops.push(async () => {
      const drained = manager.shutdown();
      await server.stop();
      await drained;
    });
    const app = await TestClient.connect(server.url);
    stops.push(async () => app.close());
    app.send({ t: "hello", token: TEST_TOKEN });
    await app.waitFor("init");
    app.send({ t: "drain", reqId: "d1" });
    expect(await app.waitFor("drained", (m) => m.reqId === "d1")).toMatchObject({ ok: false });
    waiting = 0;
    app.send({ t: "drain", reqId: "d2" });
    expect(await app.waitFor("drained", (m) => m.reqId === "d2")).toMatchObject({ ok: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Finding 8: the commit subject in review is read with a limit.
describe("finding 8: the commit subject is read with a limit", () => {
  test("a subject of a megabyte comes back cut at MAX_SUBJECT_CHARS", async () => {
    const dir = await repo();
    const message = join(root, "message.txt");
    await writeFile(message, `${"x".repeat(1_000_000)}\n`);
    await writeFile(join(dir, "a.txt"), "a\nb\nc\n");
    await gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-a", "-F", message]);
    const t = await resolveReviewTarget(dir, "HEAD");
    expect(t.label.length).toBeLessThan(MAX_SUBJECT_CHARS + 100);
    expect(t.label).toEndWith(`${"x".repeat(MAX_SUBJECT_CHARS)}..."`);
  });

  test("a short subject stays as it is", async () => {
    const dir = await repo();
    const t = await resolveReviewTarget(dir, "HEAD");
    expect(t.label).toEndWith(' "add b"');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Finding 4: `--resume --json` answers pending requests only after the daemon accepts the resume.
describe("finding 4: --resume answers pending requests only once the daemon took the resume", () => {
  const meta = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: id,
    cwd: root,
    status,
    parentId: null,
    model: { connectionId: "mac", modelId: "m" },
    permissionMode: "ask",
    createdAt: 1,
    updatedAt: 1,
    recap: "",
    branch: null,
    ...extra,
  });
  const request = { id: "perm-1", tool: "bash", args: { command: "ls" }, reasons: [], dangerous: false };

  /**
   * `taken`: the daemon takes the resume; `refused`: not_resumable; `raced` (codex round 1): another client's resume makes
   * the session queued first, then this CLI's own is refused.
   */
  async function run(mode: "taken" | "refused" | "raced", protocolVersion = 57, live = false): Promise<{ code: number; received: Record<string, unknown>[]; out: string }> {
    const received: Record<string, unknown>[] = [];
    const parent = meta("S", "stopped");
    const chip = meta("C", "waiting", { parentId: "S", permissionRequest: request });
    const fake = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { t: string; reqId?: string; id?: string };
          received.push(msg);
          if (msg.t === "hello") ws.send(JSON.stringify({ t: "init", protocolVersion, sessions: [parent, chip], connections: [], defaultConnectionId: "mac", permissionRules: { default: "ask" } }));
          if (msg.t === "resume") {
            const refusal = { t: "error", code: "not_resumable", params: { id: "S", status: "queued" }, ...(msg.reqId ? { reqId: msg.reqId } : {}) };
            if (mode === "refused") {
              ws.send(JSON.stringify(refusal));
              return;
            }
            // Queued (by this resume, or by another client's just before it); the chip's request is still pending.
            ws.send(JSON.stringify({ t: "session", session: { ...parent, status: "queued" } }));
            // A new request of the chip before the answer to the resume (codex round 2).
            if (live) ws.send(JSON.stringify({ t: "permissionRequest", id: "C", request: { ...request, id: "perm-2" } }));
            if (mode === "raced") setTimeout(() => ws.send(JSON.stringify(refusal)), 50);
            else if (msg.reqId) setTimeout(() => ws.send(JSON.stringify({ t: "resumed", reqId: msg.reqId, id: "S" })), 50);
          }
          if (msg.t === "permissionReply") setTimeout(() => ws.close(), 20);
        },
      },
    });
    try {
      let out = "";
      const code = await runCli({ kind: "resume", session: "S", waitTasks: true, machine: "json", timeoutSec: 5 }, { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (s) => void (out += s), err: () => {} });
      return { code, received, out };
    } finally {
      fake.stop(true);
    }
  }

  test("refused (not_resumable): the chip's pending request is not denied", async () => {
    const { received, out } = await run("refused");
    expect(received.some((m) => m.t === "permissionReply")).toBe(false);
    expect(JSON.parse(out.trim()).errors).toContainEqual(expect.objectContaining({ code: "not_resumable" }));
  });

  test("raced: another client's resume queues the session, this one is refused: nothing is denied", async () => {
    const { received, out } = await run("raced");
    expect(received.find((m) => m.t === "resume")).toMatchObject({ reqId: expect.any(String), id: "S" });
    expect(received.some((m) => m.t === "permissionReply")).toBe(false);
    expect(JSON.parse(out.trim()).errors).toContainEqual(expect.objectContaining({ code: "not_resumable" }));
  });

  test("raced, with a new chip request before the refusal (codex round 2): that one is not denied either", async () => {
    const { received } = await run("raced", 57, true);
    expect(received.some((m) => m.t === "permissionReply")).toBe(false);
  });

  test("taken, with a new chip request before the resumed answer: both are denied after it", async () => {
    const { received } = await run("taken", 57, true);
    const replies = received.filter((m) => m.t === "permissionReply").map((m) => m.requestId);
    expect(replies.sort()).toEqual(["perm-1", "perm-2"]);
  });

  test("taken: the pending request is denied after the daemon's resumed answer", async () => {
    const { received } = await run("taken");
    const resumeAt = received.findIndex((m) => m.t === "resume");
    const replyAt = received.findIndex((m) => m.t === "permissionReply");
    expect(resumeAt).toBeGreaterThan(-1);
    expect(replyAt).toBeGreaterThan(resumeAt);
    expect(received[replyAt]).toMatchObject({ id: "C", requestId: "perm-1", decision: "deny" });
  });

});

// ---------------------------------------------------------------------------------------------------------------
// Finding 6: Ctrl+C at any point of review returns the `interrupted` JSON and exit 130 (the daemon start wait is in
// cli-daemon.test.ts).
describe("finding 6: Ctrl+C at any point of review is the interrupted JSON and 130", () => {
  const done = (text: string, sessionId = "S1"): { code: number; result: MachineResult } => ({
    code: 0,
    result: { sessionId, outcome: "done", exitCode: 0, status: "done", role: "reviewer", model: { connectionId: "mac", modelId: "m" }, text, changedFiles: [], chips: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, denials: [], errors: [] } as unknown as MachineResult,
  });

  async function review(onRun: (n: number, ctrlC: () => void) => { code: number; result: MachineResult | null }) {
    const dir = await repo();
    let handler: (() => void) | undefined;
    let removed = false;
    let out = "";
    let runs = 0;
    const code = await runReview(
      { kind: "review", cwd: dir, target: "HEAD" },
      async () => onRun(++runs, () => handler!()),
      {
        out: (s) => void (out += s),
        err: () => {},
        onInterrupt: (h) => {
          handler = h;
          return () => void (removed = true);
        },
      },
    );
    return { code, out: out.trim(), runs, removed, handlerAt: handler };
  }

  test("during the review turn that its run did not answer (a daemon starting, or right after): 130, no answer", async () => {
    const r = await review((_n, ctrlC) => {
      ctrlC();
      return done(VALID);
    });
    expect(r.code).toBe(130);
    expect(JSON.parse(r.out)).toMatchObject({ outcome: "interrupted", exitCode: 130, sessionId: "S1", errors: [{ code: "interrupted" }] });
    expect(r.runs).toBe(1);
    expect(r.removed).toBe(true);
  });

  test("between the turns: no repair turn starts", async () => {
    const r = await review((n, ctrlC) => {
      if (n === 1) ctrlC();
      return done("not json");
    });
    expect(r.code).toBe(130);
    expect(r.runs).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ exitCode: 130, errors: [{ code: "interrupted" }] });
  });

  test("during the repair turn", async () => {
    const r = await review((n, ctrlC) => {
      if (n === 2) ctrlC();
      return done(n === 1 ? "not json" : VALID);
    });
    expect(r.code).toBe(130);
    expect(r.runs).toBe(2);
  });

  test("a turn that answered 130 itself keeps its own result (one JSON line)", async () => {
    const r = await review((_n, ctrlC) => {
      ctrlC();
      return { code: 130, result: { ...done("").result, outcome: "interrupted", exitCode: 130, status: "stopped", errors: [] } as unknown as MachineResult };
    });
    expect(r.code).toBe(130);
    expect(r.out.split("\n")).toHaveLength(1);
    expect(JSON.parse(r.out)).toMatchObject({ exitCode: 130, errors: [{ code: "interrupted" }] });
  });

  test("no Ctrl+C: the answer as before, and the handler is removed", async () => {
    const r = await review(() => done(VALID));
    expect(r.code).toBe(0);
    expect(r.removed).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Codex round 2: the start lock's holder check stops when its caller stopped waiting (the CLI's --timeout, Ctrl+C).
describe("finding 5 (codex round 2): a stopped lock wait stops its holder check", () => {
  test("processStartedAt with an aborted signal answers null at once (ps is stopped)", async () => {
    const started = Date.now();
    expect(await processStartedAt(process.pid, AbortSignal.abort())).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await processStartedAt(process.pid)).not.toBeNull();
  });

  test("takeStartLock with an aborted signal takes nothing over, not even a stale lock", async () => {
    // A lock of a process that is gone: stale, normally taken over.
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    await writeFile(join(root, START_LOCK), String(dead.pid));
    expect(await takeStartLock(root, process.pid, AbortSignal.abort())).toBeNull();
    expect((await readFile(join(root, START_LOCK), "utf8")).trim()).toBe(String(dead.pid));
    const lock = await takeStartLock(root);
    expect(lock).not.toBeNull();
    await lock!.release();
  });
});

// Web data in a session's context (WEB-137, SPEC 6.9 layer 3): the taint crosses sessions (a chip's report, note and
// question to its parent, the parent's `message_task` to a chip), stays on later turns and after a restart, and goes
// when a compaction removed every web result. Made-up hosts only: every connection goes to local servers.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import type { CompactionMethod } from "./compaction/core.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { ChatMessage, PermissionMode, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { fakeResolver, HIDDEN_PAGE } from "./testing/web-fixtures.ts";
import { createTools } from "./tools/index.ts";
import type { Dialer } from "./web/net.ts";
import { WebSettingsStore } from "./web/settings.ts";
import { deriveTaint, forwardTaint, mergeTaint, restoreTaint, taintReason } from "./web/taint.ts";
import { MAX_WEB_TAINT } from "./protocol.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};

let site: ReturnType<typeof Bun.serve>;
let searx: ReturnType<typeof Bun.serve>;
let dial: Dialer;

beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(HIDDEN_PAGE, { headers: { "content-type": "text/html" } }),
  });
  dial = () => ({ address: "127.0.0.1", family: 4, port: site.port! });
  searx = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ results: [{ title: "Kittens", url: "http://site.test/page", content: "About kittens." }] }),
  });
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  site.stop(true);
  searx.stop(true);
});

let root: string;
let repo: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-taint-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** One scripted LLM per first message (a chip's brief without its source mark). */
function routedLlm() {
  const byFirst = new Map<string, FakeLlm>();
  const firstText = (ctx: Context): string => {
    const m = ctx.messages[0];
    if (!m || m.role !== "user") return "";
    const text = typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    return text.replace(/^\[from parent "[^\n]*\]\n/, "");
  };
  const llm = (key: string): FakeLlm => {
    let l = byFirst.get(key);
    if (!l) byFirst.set(key, (l = createFakeLlm()));
    return l;
  };
  const streamFn: StreamFn = (model, ctx, opts) => llm(firstText(ctx)).streamFn(model, ctx, opts);
  return { llm, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const web = new WebSettingsStore(undefined, { searxngUrl: `http://127.0.0.1:${searx.port}` });
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 32_768, "http://llm.test/v1"),
    toolsFactory: createTools,
    worktreesDir: join(root, "worktrees"),
    maxConcurrent: 10,
    web: { settings: () => web.settings(), resolve: fakeResolver, dial },
    ...opts,
  });
  managers.push(manager);
  return { ...llms, manager };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 2000; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

const waiting = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s?.status === "waiting" && s.permissionRequest ? s : undefined;
  }, `session ${id} waits`);

const toolResults = (m: SessionManager, id: string) =>
  m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");

const search = (query: string) => ({ name: "web_search", args: { query } });
const fetchCall = (url: string) => ({ name: "web_fetch", args: { url } });
const bash = (command: string) => ({ name: "bash", args: { command } });
const notify = (text: string) => ({ name: "notify_parent", args: { text } });

const create = (m: SessionManager, prompt: string, permissionMode: PermissionMode = "auto") => m.create({ cwd: repo, prompt, model: "m", permissionMode });

/** A parent in Авто that finished its first turn. */
async function idleParent(m: SessionManager, llm: (k: string) => FakeLlm, key: string) {
  llm(key).reply({ text: ["ready"] });
  const p = await create(m, key);
  await settled(m, p.id);
  return p;
}

describe("taint across sessions", () => {
  test("a report of a chip that read a page taints the parent: bash asks, the card names the chip, no «Всегда»", async () => {
    const { manager, llm } = setup();
    const p = await idleParent(manager, llm, "parent reads chip");
    llm("parent reads chip").reply({ toolCalls: [bash("git status")] }, { text: ["ok"] });
    llm("chip reads").reply({ toolCalls: [search("kittens")] }, { toolCalls: [fetchCall("http://site.test/page")] }, { text: ["Kittens found."] });
    const chip = await manager.startTask(p.id, { title: "Reader", brief: "chip reads" });
    await settled(manager, chip.id);
    expect(manager.get(chip.id)!.webTaint).toEqual([
      { kind: "search", query: "kittens" },
      { kind: "fetch", domain: "site.test" },
    ]);
    // The report starts the parent's turn: its bash asks.
    const w = await waiting(manager, p.id);
    const via = { kind: "chip" as const, sessionId: chip.id, title: "Reader" };
    expect(w.permissionRequest).toMatchObject({
      tool: "bash",
      dangerous: false,
      reasons: [{ code: "web_tainted", params: { kind: "fetch", domain: "site.test", via: "chip", viaId: chip.id, viaTitle: "Reader" } }],
    });
    expect(w.permissionRequest!.alwaysRules).toBeUndefined();
    expect(w.webTaint).toEqual([
      { kind: "search", query: "kittens", via },
      { kind: "fetch", domain: "site.test", via },
    ]);
    // The report in the transcript says what came with it.
    const report = manager.snapshot(p.id).find((m) => m.role === "user" && m.origin?.kind === "taskReport");
    expect(report).toMatchObject({ web: [{ kind: "search", query: "kittens", via }, { kind: "fetch", domain: "site.test", via }] });
    await manager.permissionReply(p.id, w.permissionRequest!.id, "deny");
    await settled(manager, p.id);
  });

  test("a report of a chip that read nothing leaves the parent clean", async () => {
    const { manager, llm } = setup();
    const p = await idleParent(manager, llm, "parent clean chip");
    llm("parent clean chip").reply({ toolCalls: [bash("git status")] }, { text: ["ok"] });
    llm("chip works").reply({ text: ["Nothing to read."] });
    const chip = await manager.startTask(p.id, { title: "Worker", brief: "chip works" });
    await settled(manager, chip.id);
    await until(() => toolResults(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "parent runs bash");
    expect(toolResults(manager, p.id)[0]).toMatchObject({ toolName: "bash", isError: false });
    expect(manager.get(p.id)!.webTaint).toBeUndefined();
    expect(manager.snapshot(p.id).find((m) => m.role === "user" && m.origin?.kind === "taskReport")).not.toHaveProperty("web");
  });

  test("notify_parent of a chip that read a page taints the parent's turn that gets the note", async () => {
    const { manager, llm } = setup();
    const p = await idleParent(manager, llm, "parent gets note");
    // The chip reads, leaves a note, then its own bash waits (it is tainted itself): no report yet.
    llm("chip notes").reply({ toolCalls: [search("kittens")] }, { toolCalls: [notify("found kittens")] }, { toolCalls: [bash("git status")] }, { text: ["done"] });
    const chip = await manager.startTask(p.id, { title: "Noter", brief: "chip notes" });
    const cw = await waiting(manager, chip.id);
    expect(cw.permissionRequest).toMatchObject({ tool: "bash", reasons: [{ code: "web_tainted", params: { kind: "search", query: "kittens" } }] });
    // The note waits without tainting the idle parent.
    expect(manager.get(p.id)!.webTaint).toBeUndefined();
    llm("parent gets note").reply({ toolCalls: [bash("git status")] }, { text: ["ok"] });
    manager.prompt(p.id, "go on");
    const w = await waiting(manager, p.id);
    expect(w.permissionRequest).toMatchObject({ tool: "bash", reasons: [{ code: "web_tainted", params: { kind: "search", query: "kittens", via: "chip", viaTitle: "Noter" } }] });
    const note = manager.snapshot(p.id).find((m) => m.role === "user" && m.origin?.kind === "taskNote");
    expect(note).toMatchObject({ web: [{ kind: "search", query: "kittens", via: { kind: "chip", sessionId: chip.id } }] });
    await manager.permissionReply(p.id, w.permissionRequest!.id, "deny");
    await manager.permissionReply(chip.id, cw.permissionRequest!.id, "deny");
    await settled(manager, p.id);
  });

  test("message_task of a parent that read a page taints the chip", async () => {
    const { manager, llm } = setup();
    llm("parent reads http://site.test/page").reply({ toolCalls: [fetchCall("http://site.test/page")] }, { text: ["read"] });
    const p = await create(manager, "parent reads http://site.test/page");
    await settled(manager, p.id);
    llm("chip waits").reply({ text: ["idle"] }, { toolCalls: [bash("git status")] }, { text: ["ok"] });
    const chip = await manager.startTask(p.id, { title: "Helper", brief: "chip waits" });
    await settled(manager, chip.id);
    // The brief came from a tainted parent too.
    expect(manager.get(chip.id)!.webTaint).toEqual([{ kind: "fetch", domain: "site.test", via: { kind: "parent", sessionId: p.id, title: expect.any(String) } }]);
    manager.messageTask(p.id, chip.id, "run git status");
    const w = await waiting(manager, chip.id);
    expect(w.permissionRequest).toMatchObject({ tool: "bash", reasons: [{ code: "web_tainted", params: { kind: "fetch", domain: "site.test", via: "parent", viaId: p.id } }] });
    await manager.permissionReply(chip.id, w.permissionRequest!.id, "deny");
    await settled(manager, chip.id);
  });

  test("a brief and message_task of a clean parent leave the chip clean", async () => {
    const { manager, llm } = setup();
    const p = await idleParent(manager, llm, "clean parent");
    llm("clean chip").reply({ text: ["idle"] }, { toolCalls: [bash("git status")] }, { text: ["ok"] });
    const chip = await manager.startTask(p.id, { title: "Helper", brief: "clean chip" });
    await settled(manager, chip.id);
    manager.messageTask(p.id, chip.id, "run git status");
    await until(() => toolResults(manager, chip.id).length === 1 && manager.get(chip.id)!.status === "done", "chip runs bash");
    expect(toolResults(manager, chip.id)[0]).toMatchObject({ toolName: "bash", isError: false });
    expect(manager.get(chip.id)!.webTaint).toBeUndefined();
  });
});

/** A compaction that keeps only the messages `keep` picks (all of them `===` the input), behind a short summary. */
function method(keep: (m: AgentMessage, i: number, all: readonly AgentMessage[]) => boolean): CompactionMethod {
  return {
    id: "summary",
    compact: async ({ messages }) => ({
      messages: [{ role: "user", content: "SUMMARY", timestamp: Date.now() } as AgentMessage, ...messages.filter(keep)],
      summary: "SUMMARY",
    }),
  };
}
const lastOnly = () => method((_m, i, all) => i === all.length - 1);

describe("taint across sessions: later deliveries (codex round 1)", () => {
  test("a card already open loses «Всегда» when a chip's report with web data comes in", async () => {
    const { manager, llm } = setup();
    llm("open card").reply({ toolCalls: [bash("frobnicate --all")] }, { text: ["ok"] });
    const p = await create(manager, "open card");
    const first = await waiting(manager, p.id);
    expect(first.permissionRequest!.alwaysRules).toBeDefined();
    llm("chip reads late").reply({ toolCalls: [search("kittens")] }, { text: ["found"] });
    const chip = await manager.startTask(p.id, { title: "Late", brief: "chip reads late" });
    await settled(manager, chip.id);
    const next = await until(() => {
      const x = manager.get(p.id);
      return x?.permissionRequest && x.permissionRequest.id !== first.permissionRequest!.id ? x : undefined;
    }, "new card");
    const tainted = next.permissionRequest!.reasons.find((r) => r.code === "web_tainted");
    expect(tainted?.params).toMatchObject({ kind: "search", query: "kittens", via: "chip", viaTitle: "Late" });
    expect(next.permissionRequest!.alwaysRules).toBeUndefined();
    await expect(manager.permissionReply(p.id, first.permissionRequest!.id, "always")).rejects.toMatchObject({ code: "permission_request_gone" });
    await manager.permissionReply(p.id, next.permissionRequest!.id, "deny");
  });

  test("list_tasks brings a chip's result with its web data, also after the parent's compaction cleaned it", async () => {
    const { manager, llm } = setup({ compactionMethod: lastOnly });
    const p = await idleParent(manager, llm, "parent lists");
    llm("parent lists").reply({ text: ["noted the report with a fairly long answer here"] });
    llm("chip lists").reply({ toolCalls: [search("kittens")] }, { text: ["found"] });
    const chip = await manager.startTask(p.id, { title: "Lister", brief: "chip lists" });
    await settled(manager, chip.id);
    await until(() => manager.get(p.id)!.status === "done" && manager.get(p.id)!.webTaint, "parent took the report");
    await manager.compact(p.id);
    expect(manager.get(p.id)!.webTaint).toBeUndefined();
    llm("SUMMARY").reply({ toolCalls: [{ name: "list_tasks", args: {} }] }, { toolCalls: [bash("git status")] }, { text: ["ok"] });
    manager.prompt(p.id, "what did the tasks find");
    const w = await waiting(manager, p.id);
    expect(w.permissionRequest).toMatchObject({ tool: "bash", reasons: [{ code: "web_tainted", params: { kind: "search", query: "kittens", via: "chip", viaId: chip.id } }] });
    await manager.permissionReply(p.id, w.permissionRequest!.id, "deny");
    await settled(manager, p.id);
  });

  test("a chip proposed after a read starts with the web data, though the parent was compacted clean since", async () => {
    const { manager, llm } = setup({ compactionMethod: lastOnly });
    llm("propose http://site.test/page").reply({ toolCalls: [fetchCall("http://site.test/page")] }, { text: ["read the page and wrote a long enough answer"] });
    const p = await create(manager, "propose http://site.test/page");
    await settled(manager, p.id);
    const proposal = manager.proposeChip(p.id, "call-1", "Later", "chip later");
    expect(proposal.web).toEqual([{ kind: "fetch", domain: "site.test" }]);
    await manager.compact(p.id);
    expect(manager.get(p.id)!.webTaint).toBeUndefined();
    llm("chip later").reply({ text: ["idle"] });
    const started = await manager.chipProposalReply(p.id, proposal.id, "start");
    const chip = manager.get(started.chipId!)!;
    expect(chip.webTaint).toEqual([{ kind: "fetch", domain: "site.test", via: { kind: "parent", sessionId: p.id, title: expect.any(String) } }]);
  });
});

describe("taint while the web data is in the context", () => {
  test("it survives a daemon restart, and the next turn still asks", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("restart http://site.test/page").reply({ toolCalls: [fetchCall("http://site.test/page")] }, { text: ["read"] });
    const s = await create(first.manager, "restart http://site.test/page");
    await settled(first.manager, s.id);
    expect(first.manager.get(s.id)!.webTaint).toEqual([{ kind: "fetch", domain: "site.test" }]);
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);

    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.webTaint).toEqual([{ kind: "fetch", domain: "site.test" }]);
    second.llm("restart http://site.test/page").reply({ toolCalls: [bash("git status")] }, { text: ["ok"] });
    second.manager.prompt(s.id, "now run it");
    const w = await waiting(second.manager, s.id);
    expect(w.permissionRequest).toMatchObject({ tool: "bash", reasons: [{ code: "web_tainted", params: { kind: "fetch", domain: "site.test" } }] });
    expect(w.permissionRequest!.alwaysRules).toBeUndefined();
    await second.manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    await settled(second.manager, s.id);
  });

  test("a saved record that lost the list still finds the page in its transcript", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("lost http://site.test/page").reply({ toolCalls: [fetchCall("http://site.test/page")] }, { text: ["read"] });
    const s = await create(first.manager, "lost http://site.test/page");
    await settled(first.manager, s.id);
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);
    const record = (await store.load()).find((r) => r.id === s.id)!;
    delete (record as { webTaint?: unknown }).webTaint;
    await store.save(record);

    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.webTaint).toEqual([{ kind: "fetch", domain: "site.test" }]);
  });

  test("a compaction that removed the web results cleans the session; bash runs again without asking", async () => {
    const { manager, llm } = setup({ compactionMethod: lastOnly });
    llm("compact http://site.test/page").reply(
      { toolCalls: [fetchCall("http://site.test/page")] },
      { text: ["read the whole long page and here is a long answer about it"] },
    );
    const s = await create(manager, "compact http://site.test/page");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.webTaint).toHaveLength(1);
    await manager.compact(s.id);
    expect(manager.get(s.id)!.webTaint).toBeUndefined();
    // The model's view starts with the summary now.
    llm("SUMMARY").reply({ toolCalls: [bash("git status")] }, { text: ["ok"] });
    manager.prompt(s.id, "run it");
    await until(() => toolResults(manager, s.id).length === 2 && manager.get(s.id)!.status === "done", "bash runs");
    expect(toolResults(manager, s.id)[1]).toMatchObject({ toolName: "bash", isError: false });
  });

  test("a compaction that kept a web result keeps the taint", async () => {
    // Drops the first prompt only: the page's call and result stay.
    const { manager, llm } = setup({ compactionMethod: () => method((_m, i) => i > 0) });
    llm("keep http://site.test/page").reply({ toolCalls: [fetchCall("http://site.test/page")] }, { text: ["read"] });
    const s = await create(manager, "keep http://site.test/page");
    await settled(manager, s.id);
    await manager.compact(s.id);
    expect(manager.get(s.id)!.webTaint).toEqual([{ kind: "fetch", domain: "site.test" }]);
  });

  test("a new session is clean", async () => {
    const { manager, llm } = setup();
    llm("fresh").reply({ toolCalls: [bash("git status")] }, { text: ["ok"] });
    const s = await create(manager, "fresh");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.webTaint).toBeUndefined();
    expect(toolResults(manager, s.id)[0]).toMatchObject({ toolName: "bash", isError: false });
  });
});

describe("taint lists", () => {
  const via = { kind: "chip" as const, sessionId: "c1", title: "C" };

  test("merge drops repeats (the repeat is the latest), keeps the newest MAX_WEB_TAINT", () => {
    const a = { kind: "fetch" as const, domain: "a.test" };
    const b = { kind: "search" as const, query: "q" };
    expect(mergeTaint([a, b], [a])).toEqual([b, a]);
    expect(mergeTaint([a], [{ ...a, via }])).toEqual([a, { ...a, via }]);
    expect(mergeTaint(undefined, [])).toBeUndefined();
    const many = Array.from({ length: MAX_WEB_TAINT + 5 }, (_, i) => ({ kind: "fetch" as const, domain: `d${i}.test` }));
    const kept = mergeTaint(undefined, many)!;
    expect(kept).toHaveLength(MAX_WEB_TAINT);
    expect(kept.at(-1)).toEqual({ kind: "fetch", domain: `d${MAX_WEB_TAINT + 4}.test` });
  });

  test("the reason names the latest read and who read it; forwarding sets the sender", () => {
    expect(taintReason([{ kind: "fetch", domain: "a.test" }, { kind: "search", query: "q", via }])).toEqual({
      code: "web_tainted",
      params: { kind: "search", query: "q", via: "chip", viaId: "c1", viaTitle: "C" },
    });
    const parent = { kind: "parent" as const, sessionId: "p", title: "P" };
    expect(forwardTaint([{ kind: "fetch", domain: "a.test", via }], parent)).toEqual([{ kind: "fetch", domain: "a.test", via: parent }]);
    expect(forwardTaint(undefined, parent)).toBeUndefined();
  });

  test("derive finds framed web results and marked messages; a failed call without web text is not one", () => {
    const frame = (from: string) => `<<<untrusted-web-data 0a1b2c3d from ${from}>>>\nx\n<<<end-untrusted-web-data 0a1b2c3d>>>`;
    const result = (toolName: string, text: string, details?: unknown): AgentMessage =>
      ({ role: "toolResult", toolCallId: "1", toolName, content: [{ type: "text", text }], isError: false, timestamp: 1, details }) as AgentMessage;
    expect(
      deriveTaint([
        result("web_fetch", frame("a.test"), { webFetch: { domain: "a.test" } }),
        result("web_fetch", `web_fetch: redirected\n${frame("b.test")}`),
        result("web_fetch", "web_fetch: cannot connect"),
        result("web_search", `Results for "cats" (1):\n${frame("web search results")}`),
        result("bash", frame("evil.test")),
        { role: "user", content: "hi", timestamp: 1, web: [{ kind: "fetch", domain: "c.test", via }] } as AgentMessage,
      ]),
    ).toEqual([
      { kind: "fetch", domain: "a.test" },
      { kind: "fetch", domain: "b.test" },
      { kind: "search", query: "cats" },
      { kind: "fetch", domain: "c.test", via },
    ]);
    expect(deriveTaint([result("web_fetch", "nothing")])).toBeUndefined();
  });

  test("restore keeps only well-formed entries", () => {
    expect(restoreTaint("x")).toBeUndefined();
    expect(restoreTaint([{ kind: "fetch", domain: "a.test", extra: 1 }, { kind: "fetch" }, { kind: "search", query: "q", via: { kind: "x" } }, null])).toEqual([
      { kind: "fetch", domain: "a.test" },
    ]);
  });
});

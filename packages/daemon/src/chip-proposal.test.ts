// Chip proposals (CHAT-099, DESIGN-SPEC 5.5 element 04): `propose_chip`, `chipProposalReply`, saving, restart, protocol.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { readFileSync } from "node:fs";
import { SessionStore } from "./store.ts";
import { DaemonError } from "./errors.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { CHIP_PROPOSAL_PROTOCOL, compareProtocol, supportsChipProposals } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type ChatMessage, type ChipProposal, type MessageOrigin, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let root: string;
let repo: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chip-proposal-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const firstText = (ctx: Context): string => {
  const m = ctx.messages[0];
  if (!m || m.role !== "user") return "";
  // A chip's brief starts with the parent's source mark (TALK-120): routed by the brief itself.
  return (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")).replace(/^\[from parent "[^\n]*\]\n/, "");
};

/** A chip's turns go to the LLM of its brief, the rest to `parent`. */
function routedLlm() {
  const parent = createFakeLlm();
  const byBrief = new Map<string, FakeLlm>();
  const streamFn: StreamFn = (model, ctx, opts) => (byBrief.get(firstText(ctx)) ?? parent).streamFn(model, ctx, opts);
  const chip = (brief: string): FakeLlm => {
    let llm = byBrief.get(brief);
    if (!llm) byBrief.set(brief, (llm = createFakeLlm()));
    return llm;
  };
  return { parent, chip, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
    maxConcurrent: 10,
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { ...llms, manager, events };
}

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

function reports(m: SessionManager, id: string): Extract<MessageOrigin, { kind: "taskReport" }>[] {
  return m.snapshot(id).flatMap((x) => (x.role === "user" && x.origin?.kind === "taskReport" ? [x.origin] : []));
}

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}

function lastResultText(llm: FakeLlm, n: number): string {
  const r = llm.calls[n]!.messages.findLast((m) => m.role === "toolResult");
  if (!r || r.role !== "toolResult") return "";
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

async function rejection(p: Promise<unknown>): Promise<DaemonError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DaemonError) return err;
    throw err;
  }
  throw new Error("expected a rejection");
}

const BRIEF = "Cut bash output at a character boundary, not a byte. Add a test with Cyrillic at the buffer's end.";
const propose = (title: unknown, brief: unknown = BRIEF) => ({ name: "propose_chip", args: { title, brief } });

/** A root session that proposed one chip and finished its turn; the proposal as the session has it. */
async function proposed(s: ReturnType<typeof setup>, title = "Cut bash output by characters") {
  s.parent.reply({ toolCalls: [propose(title)] }, { text: ["Proposed a chip."] });
  const p = await s.manager.create({ cwd: repo, prompt: "work", model: "parent-model", permissionMode: "ask" });
  const end = await settled(s.manager, p.id);
  expect(end.status).toBe("done");
  return { p, proposal: end.chipProposals![0]! };
}

describe("propose_chip", () => {
  test("a pending proposal on the session and in the result; the turn does not wait; no permission asked", async () => {
    const s = setup();
    const { p, proposal } = await proposed(s);
    expect(proposal).toMatchObject({ title: "Cut bash output by characters", brief: BRIEF, status: "pending" });
    expect(s.events.some((e) => e.t === "permissionRequest")).toBe(false);
    // Nothing started.
    expect(s.manager.listTasks(p.id)).toEqual([]);
    const [result] = toolResults(s.manager, p.id);
    expect(result).toMatchObject({ toolName: "propose_chip", chipProposal: proposal.id, toolCallId: proposal.toolCallId });
    expect(lastResultText(s.parent, 1)).toContain("Proposed to the user");
    expect(s.events.some((e) => e.t === "session" && e.session.id === p.id && e.session.chipProposals?.length === 1)).toBe(true);
  });

  test("bad arguments are an error result for the model; no proposal", async () => {
    const s = setup();
    s.parent.reply({ toolCalls: [propose("  ")] }, { toolCalls: [propose("x".repeat(81))] }, { toolCalls: [propose("ok", " ")] }, { text: ["done"] });
    const p = await s.manager.create({ cwd: repo, prompt: "bad", model: "m", permissionMode: "bypass" });
    const end = await settled(s.manager, p.id);
    expect(end.chipProposals).toBeUndefined();
    expect(toolResults(s.manager, p.id).map((r) => r.isError)).toEqual([true, true, true]);
    expect(lastResultText(s.parent, 2)).toContain("keep it within 80");
    expect(lastResultText(s.parent, 3)).toContain("`brief` must not be empty");
  });

  test("no tool in a chip or a session without a folder; one line in the root prompt", async () => {
    const s = setup();
    s.parent.reply({ text: ["scratch"] });
    const scratch = await s.manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m", permissionMode: "bypass" });
    await settled(s.manager, scratch.id);
    expect(s.parent.calls[0]!.tools?.map((t) => t.name)).not.toContain("propose_chip");

    const { p, proposal } = await proposed(s);
    expect(s.parent.calls[1]!.tools?.map((t) => t.name)).toContain("propose_chip");
    s.chip(BRIEF).reply({ text: ["chip"] });
    s.parent.reply({ text: ["noted"] });
    const done = await s.manager.chipProposalReply(p.id, proposal.id, "start");
    await settled(s.manager, done.chipId!);
    expect(s.chip(BRIEF).calls[0]!.tools?.map((t) => t.name)).not.toContain("propose_chip");
  });
});

describe("chipProposalReply", () => {
  test("start: the chip as startChip makes it, named by the title, the brief as its task; its report reaches the parent", async () => {
    const s = setup();
    const { p, proposal } = await proposed(s);
    const gate = deferred();
    s.chip(BRIEF).reply({ gate: gate.promise, text: ["Cut by characters.\nTests pass."] });
    s.parent.reply({ text: ["Noted."] });
    const created: string[] = [];
    const after = await s.manager.chipProposalReply(p.id, proposal.id, "start", (id) => created.push(id));
    expect(after).toMatchObject({ id: proposal.id, status: "started" });
    expect(created).toEqual([after.chipId!]);
    const chip = s.manager.get(after.chipId!)!;
    expect(chip).toMatchObject({ parentId: p.id, title: "Cut bash output by characters", branch: "agent/cut-bash-output-by-characters", isolation: "worktree", model: { modelId: "parent-model" } });
    await until(() => s.manager.snapshot(chip.id).length > 0, "the chip's brief");
    expect(s.manager.snapshot(chip.id)[0]).toMatchObject({ role: "user", text: BRIEF, origin: { kind: "parent", parentId: p.id } });
    expect(s.manager.get(p.id)!.chipProposals![0]).toMatchObject({ status: "started", chipId: chip.id });
    expect(typeof s.manager.get(p.id)!.chipProposals![0]!.decidedAt).toBe("number");
    // Answered once: a second reply is refused.
    expect((await rejection(s.manager.chipProposalReply(p.id, proposal.id, "start"))).code).toBe("chip_proposal_gone");
    gate.resolve();
    await until(() => reports(s.manager, p.id).length === 1, "the report");
    expect(reports(s.manager, p.id)[0]).toMatchObject({ taskId: chip.id, title: "Cut bash output by characters", status: "done" });
  });

  test("dismiss marks it; nothing starts; unknown proposals and sessions are refused", async () => {
    const s = setup();
    const { p, proposal } = await proposed(s);
    const after = await s.manager.chipProposalReply(p.id, proposal.id, "dismiss");
    expect(after).toMatchObject({ status: "dismissed" });
    expect(after.chipId).toBeUndefined();
    expect(s.manager.listTasks(p.id)).toEqual([]);
    expect((await rejection(s.manager.chipProposalReply(p.id, proposal.id, "start"))).code).toBe("chip_proposal_gone");
    expect((await rejection(s.manager.chipProposalReply(p.id, "nope", "dismiss"))).code).toBe("chip_proposal_gone");
    expect((await rejection(s.manager.chipProposalReply("nope", proposal.id, "dismiss"))).code).toBe("unknown_session");
  });

  test("the chip limit: chip_limit, the proposal stays pending and starts once a place is free", async () => {
    const s = setup({ maxActiveTasks: 1 });
    s.parent.reply({ toolCalls: [propose("First"), propose("Second", "Another brief")] }, { text: ["two"] });
    const p = await s.manager.create({ cwd: repo, prompt: "work", model: "m", permissionMode: "bypass" });
    const [one, two] = (await settled(s.manager, p.id)).chipProposals!;
    const gate = deferred();
    s.chip(BRIEF).reply({ gate: gate.promise, text: ["first done"] });
    s.parent.reply({ text: ["noted"] }, { text: ["noted"] });
    await s.manager.chipProposalReply(p.id, one!.id, "start");
    const err = await rejection(s.manager.chipProposalReply(p.id, two!.id, "start"));
    expect(err.code).toBe("chip_limit");
    expect(err.params).toMatchObject({ id: p.id, active: 1, max: 1 });
    expect(s.manager.get(p.id)!.chipProposals![1]!.status).toBe("pending");
    gate.resolve();
    await until(() => reports(s.manager, p.id).length === 1 && s.manager.get(p.id)!.status === "done", "first report");
    s.chip("Another brief").reply({ text: ["second done"] });
    expect((await s.manager.chipProposalReply(p.id, two!.id, "start")).status).toBe("started");
  });

  test("two starts at once: one chip, the second is chip_proposal_gone", async () => {
    const s = setup();
    const { p, proposal } = await proposed(s);
    s.chip(BRIEF).reply({ text: ["ok"] });
    s.parent.reply({ text: ["noted"] });
    const results = await Promise.allSettled([s.manager.chipProposalReply(p.id, proposal.id, "start"), s.manager.chipProposalReply(p.id, proposal.id, "start")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected")!;
    expect((failed.reason as DaemonError).code).toBe("chip_proposal_gone");
    expect(s.manager.listTasks(p.id)).toHaveLength(1);
  });
});

describe("restart", () => {
  test("proposals are saved with the session and come back with their status", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.parent.reply({ toolCalls: [propose("Keep"), propose("Drop", "Drop brief")] }, { text: ["two"] });
    const p = await first.manager.create({ cwd: repo, prompt: "work", model: "m", permissionMode: "bypass" });
    const [keep, drop] = (await settled(first.manager, p.id)).chipProposals!;
    await first.manager.chipProposalReply(p.id, drop!.id, "dismiss");
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${p.id}.json`), "utf8")) as SessionRecord;
        return rec.chipProposals?.[1]?.status === "dismissed" ? rec : undefined;
      } catch {
        return undefined;
      }
    }, "saved");
    await first.manager.shutdown();

    const second = setup({ store });
    await second.manager.restore();
    const back = second.manager.get(p.id)!;
    expect(back.chipProposals!.map((x: ChipProposal) => [x.title, x.status])).toEqual([
      ["Keep", "pending"],
      ["Drop", "dismissed"],
    ]);
    expect(toolResults(second.manager, p.id).map((r) => r.chipProposal)).toEqual([keep!.id, drop!.id]);
    // A pending one can still be started after the restart.
    second.chip(BRIEF).reply({ text: ["ok"] });
    second.parent.reply({ text: ["noted"] });
    expect((await second.manager.chipProposalReply(p.id, keep!.id, "start")).status).toBe("started");
  });
});

describe("save", () => {
  test("a decision that did not reach the disk: save_failed; it holds in memory, a start is not repeated", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const save = store.save.bind(store);
    let fail = false;
    store.save = async (r) => {
      if (fail) throw new Error("disk full");
      return save(r);
    };
    const s = setup({ store });
    const { p, proposal } = await proposed(s);
    s.chip(BRIEF).reply({ text: ["ok"] });
    s.parent.reply({ text: ["noted"] });
    fail = true;
    const err = await rejection(s.manager.chipProposalReply(p.id, proposal.id, "start"));
    expect(err.code).toBe("save_failed");
    fail = false;
    expect(s.manager.get(p.id)!.chipProposals![0]!.status).toBe("started");
    expect((await rejection(s.manager.chipProposalReply(p.id, proposal.id, "start"))).code).toBe("chip_proposal_gone");
    expect(s.manager.listTasks(p.id)).toHaveLength(1);
  });
});

describe("protocol", () => {
  test("version 12 proposes chips; 11 does not", () => {
    expect(CHIP_PROPOSAL_PROTOCOL).toBe(12);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(CHIP_PROPOSAL_PROTOCOL);
    expect(supportsChipProposals(compareProtocol(12))).toBe(true);
    expect(supportsChipProposals(compareProtocol(11))).toBe(false);
    expect(supportsChipProposals(null)).toBe(false);
  });

  test("chipProposalReply over the wire: chipProposalReplied after the chip's session; errors by reqId", async () => {
    const s = setup();
    const { p, proposal } = await proposed(s);
    const server = startServer({ manager: s.manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    c.send({ t: "chipProposalReply", reqId: "x", id: p.id, proposalId: "nope", action: "dismiss" });
    const err = await c.waitFor("error", (m) => m.reqId === "x");
    expect(err).toMatchObject({ code: "chip_proposal_gone", params: { id: p.id, proposalId: "nope" } });
    s.chip(BRIEF).reply({ text: ["ok"] });
    s.parent.reply({ text: ["noted"] });
    c.send({ t: "chipProposalReply", reqId: "r1", id: p.id, proposalId: proposal.id, action: "start" });
    const replied = await c.waitFor("chipProposalReplied", (m) => m.reqId === "r1");
    expect(replied.proposal).toMatchObject({ id: proposal.id, status: "started" });
    expect(c.received.some((m) => m.t === "session" && m.session.id === replied.proposal.chipId)).toBe(true);
  });
});

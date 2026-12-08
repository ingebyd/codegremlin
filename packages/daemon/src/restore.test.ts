// The assembled core: tools, store and system prompt wired into the manager and the server,
// and sessions surviving a daemon restart (SPEC 9).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localModel } from "./models.ts";
import type { ChatMessage } from "./protocol.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

let root: string;
let project: string;
let store: SessionStore<SessionRecord>;
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-restore-"));
  project = join(root, "project");
  store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  await rm(root, { recursive: true, force: true });
});

/** One daemon instance: a manager on the shared store, restored, behind a WebSocket server. */
async function startDaemon(llm: FakeLlm) {
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    // Groups on demand (TOOL-173): the start fits a 4K window again.
    toolGroups: {},
    toolsFactory: createTools,
    store,
    systemPrompt: systemPromptBuilder(),
  });
  await manager.restore();
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 4096 }] }),
    llmUrl: "http://llm.test/v1",
    token: TEST_TOKEN,
  });
  servers.push(server);
  const client = await TestClient.connect(server.url);
  clients.push(client);
  client.send({ t: "hello", token: TEST_TOKEN });
  const init = await client.waitFor("init");
  return { manager, server, client, init };
}

async function stopDaemon(d: Awaited<ReturnType<typeof startDaemon>>): Promise<void> {
  const drained = d.manager.shutdown();
  await d.server.stop();
  await drained;
}

describe("assembled core", () => {
  test("a session runs tools in its cwd with the system prompt, and is saved after the turn", async () => {
    const llm = createFakeLlm();
    llm.reply(
      { text: ["Creating the file."], toolCalls: [{ name: "write", args: { path: "notes.txt", content: "hello\n" } }] },
      { text: ["Created notes.txt."] },
    );
    const saves: SessionRecord[] = [];
    const save = store.save.bind(store);
    store.save = async (r) => {
      saves.push(r);
      await save(r);
    };
    const d = await startDaemon(llm);
    d.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt: "create notes.txt" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");

    expect(await readFile(join(project, "notes.txt"), "utf8")).toBe("hello\n");
    expect(d.client.received.some((m) => m.t === "toolStart" && m.name === "write")).toBe(true);
    // The prompt is rendered for this session's folder and lists the tools.
    expect(llm.calls[0]!.systemPrompt).toContain(`Working folder: ${project}`);
    expect(llm.calls[0]!.systemPrompt).not.toContain("{{");
    // The core and `tools_enable` (TOOL-173): the chip, drawing and dev server tools are groups on demand.
    expect(llm.calls[0]!.tools?.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "start_subagent", "list_subagents", "ask_user", "chapter", "update_plan", "propose_chip", "turn_summary", "role_switch", "tools_enable"]);

    await stopDaemon(d);
    // Checkpoints: the prompt, the tool turn (its file is already written), the finished run.
    expect(saves.map((r) => [r.status, r.messages.map((m) => m.role).join(",")])).toEqual([
      ["running", "user"],
      ["running", "user,assistant,toolResult"],
      ["done", "user,assistant,toolResult,assistant"],
    ]);
    const [record] = await store.load();
    expect(record).toMatchObject({ id, status: "done", cwd: project, recap: "Created notes.txt." });
    expect(record!.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  test("each tool result is saved as soon as the call ends, not after the whole batch", async () => {
    const llm = createFakeLlm();
    llm.reply(
      {
        toolCalls: [
          { name: "write", args: { path: "a.txt", content: "a" } },
          { name: "write", args: { path: "b.txt", content: "b" } },
        ],
      },
      { text: ["Done."] },
    );
    const saves: SessionRecord[] = [];
    const save = store.save.bind(store);
    store.save = async (r) => {
      saves.push(r);
      await save(r);
    };
    const d = await startDaemon(llm);
    d.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt: "two files" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d);
    expect(saves.map((r) => r.messages.map((m) => m.role).join(","))).toEqual([
      "user",
      "user,assistant,toolResult",
      "user,assistant,toolResult,toolResult",
      "user,assistant,toolResult,toolResult,assistant",
    ]);
  });

  test("after a restart a stopped session is listed in init with its full history and can be continued", async () => {
    const llm1 = createFakeLlm();
    llm1.reply({ text: ["First answer."] }, { hang: true });
    const d1 = await startDaemon(llm1);
    d1.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt: "first task" });
    const { id } = await d1.client.waitFor("created");
    await d1.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    // A second turn is still running when the daemon stops.
    d1.client.send({ t: "prompt", id, text: "second task" });
    await llm1.waitForCall(2);
    await stopDaemon(d1);

    // A new daemon (manager and server) on the same store.
    const llm2 = createFakeLlm();
    llm2.reply({ text: ["Third answer."] });
    const d2 = await startDaemon(llm2);
    const restored = d2.init.sessions.find((s) => s.id === id);
    expect(restored).toMatchObject({ id, status: "stopped", title: "first task", cwd: project, recap: "First answer." });

    d2.client.send({ t: "open", id });
    const snapshot = await d2.client.waitFor("snapshot", (m) => m.id === id);
    expect(snapshot.messages.map((m) => [m.role, "text" in m ? m.text : ""])).toEqual([
      ["user", "first task"],
      ["assistant", "First answer."],
      ["user", "second task"],
      ["assistant", ""],
    ]);
    expect(snapshot.messages[3]).toMatchObject({ role: "assistant", error: { code: "aborted" } });

    // Continue: the model sees the whole history, and the new turn is saved too.
    d2.client.send({ t: "prompt", id, text: "third task" });
    await d2.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const sent = llm2.calls[0]!.messages.map((m) => m.role);
    expect(sent).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(llm2.calls[0]!.systemPrompt).toContain(`Working folder: ${project}`);
    // Old messages are not sent to clients again as new `message` events.
    const texts = d2.client.received.flatMap((m) => (m.t === "message" && "text" in m.message ? [m.message.text] : []));
    expect(texts).toEqual(["third task", "Third answer."]);

    await stopDaemon(d2);
    const [record] = await store.load();
    expect(record!.status).toBe("done");
    expect(record!.messages).toHaveLength(6);
  });

  // POLISH-069: some servers give every call of a reply the id "" or repeat one; each call keeps its own
  // result, in the snapshot and after a restart (the n-th result with an id answers the n-th call with it).
  test.each<[string, { blankIds?: boolean; ids?: string[] }, number]>([
    ["two calls with blank ids", { blankIds: true }, 2],
    ["three calls with blank ids", { blankIds: true }, 3],
    ["three calls with a repeated id", { ids: ["dup", "dup", "dup"] }, 3],
  ])("%s keep a result each, also after a restart", async (_name, ids, n) => {
    await mkdir(project, { recursive: true });
    const files = Array.from({ length: n }, (_, i) => `f${i}.txt`);
    for (const [i, f] of files.entries()) await writeFile(join(project, f), `content ${i}\n`);
    const llm1 = createFakeLlm();
    llm1.reply({ ...ids, toolCalls: files.map((path) => ({ name: "read", args: { path } })) }, { text: ["Read them."] });
    const d1 = await startDaemon(llm1);
    d1.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt: "read files" });
    const { id } = await d1.client.waitFor("created");
    await d1.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    // The model got one result per call, in the calls' order.
    const sent = llm1.calls[1]!.messages.filter((m) => m.role === "toolResult");
    expect(sent.map((m) => (m.role === "toolResult" ? m.content.map((c) => (c.type === "text" ? c.text : "")).join("") : ""))).toEqual(
      files.map((_, i) => expect.stringContaining(`content ${i}`)),
    );
    const check = (messages: ChatMessage[]) => {
      const call = messages.find((m) => m.role === "assistant" && m.toolCalls.length > 0);
      expect(call?.role === "assistant" ? call.toolCalls.map((c) => [c.id, (c.args as { path: string }).path]) : []).toEqual(
        files.map((f) => [ids.ids?.[0] ?? "", f]),
      );
      const results = messages.filter((m) => m.role === "toolResult");
      expect(results.map((m) => (m.role === "toolResult" ? [m.toolCallId, m.text.includes(`content ${results.indexOf(m)}`)] : []))).toEqual(
        files.map(() => [ids.ids?.[0] ?? "", true]),
      );
    };
    d1.client.send({ t: "open", id });
    check((await d1.client.waitFor("snapshot", (m) => m.id === id)).messages);
    await stopDaemon(d1);

    const d2 = await startDaemon(createFakeLlm());
    d2.client.send({ t: "open", id });
    check((await d2.client.waitFor("snapshot", (m) => m.id === id)).messages);
    await stopDaemon(d2);
  });

  test("a record saved as running or queued (daemon crashed) comes back stopped", async () => {
    const base = {
      parentId: null,
      title: "t",
      repoRoot: project,
      cwd: project,
      branch: null,
      isolation: "in-place" as const,
      model: { connectionId: "local", modelId: "fake-model" },
      permissionMode: "bypass" as const,
      recap: "",
      createdAt: 1,
      updatedAt: 1,
      messages: [{ role: "user" as const, content: "hi", timestamp: 1 }],
    };
    await store.save({ ...base, id: "aaa-running", status: "running" });
    await store.save({ ...base, id: "bbb-queued", status: "queued" });
    await store.save({ ...base, id: "ccc-error", status: "error", error: { code: "llm_error", detail: "boom" } });
    // Valid JSON with the right id, but not a session: skipped, the rest still load.
    await writeFile(join(store.dir, "ddd-broken.json"), JSON.stringify({ id: "ddd-broken" }));
    await store.save({ ...base, id: "eee-bad-messages", status: "done", messages: [null as never] });
    // A message of a known role without its content would break `snapshot` and the next run.
    await store.save({ ...base, id: "ggg-no-content", status: "done", messages: [{ role: "assistant" } as never] });
    // Fields that `snapshot` and `--list` format: a numeric error text, a date out of range.
    await store.save({
      ...base,
      id: "hhh-bad-error",
      status: "error",
      messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: 42 } as never],
    });
    await store.save({ ...base, id: "iii-bad-date", status: "done", updatedAt: 1e300 });
    const { updatedAt: _u, ...noUpdatedAt } = { ...base, id: "fff-no-time", status: "done" as const };
    await writeFile(join(store.dir, "fff-no-time.json"), JSON.stringify(noUpdatedAt));

    const llm = createFakeLlm();
    const d = await startDaemon(llm);
    const byId = Object.fromEntries(d.init.sessions.map((s) => [s.id, s]));
    expect(Object.keys(byId).sort()).toEqual(["aaa-running", "bbb-queued", "ccc-error"]);
    expect(byId["aaa-running"]!.status).toBe("stopped");
    expect(byId["bbb-queued"]!.status).toBe("stopped");
    expect(byId["ccc-error"]).toMatchObject({ status: "error", error: { code: "llm_error", detail: "boom" } });

    d.client.send({ t: "prompt", id: "aaa-running", text: "go on" });
    await d.client.waitFor("session", (m) => m.session.id === "aaa-running" && m.session.status === "done");
    expect(llm.calls[0]!.messages.map((m) => m.role)).toEqual(["user", "user"]);
    await stopDaemon(d);
  });
});

import { describe, expect, test } from "bun:test";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "@mariozechner/pi-ai";
import type { ServerMessage, SessionMeta, SessionStatus, UserError } from "./protocol.ts";
import { localModel } from "./models.ts";
import { type CreateSessionInput, SessionManager, type SessionManagerOptions, type SessionRecord, makeRecap } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";

/**
 * `manager.create` for an in-place session: it is registered before the promise is returned, so the
 * test gets its metadata at once, as the call left it (no microtask in between).
 */
function createNow(manager: SessionManager, input: CreateSessionInput): SessionMeta {
  const before = manager.list().length;
  manager.create({ inPlace: true, ...input }).catch((err) => console.error("createNow:", err));
  const list = manager.list();
  if (list.length !== before + 1) throw new Error("create did not register a session synchronously");
  return list[list.length - 1]!;
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    ...opts,
  });
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));

  /** Statuses a session went through, from `session` events. */
  const statuses = (id: string): SessionStatus[] =>
    events.flatMap((e) => (e.t === "session" && e.session.id === id ? [e.session.status] : [])).filter(
      (s, i, arr) => i === 0 || arr[i - 1] !== s,
    );

  const waitStatus = (id: string, status: SessionStatus): Promise<void> =>
    new Promise((resolve) => {
      if (manager.get(id)?.status === status) return resolve();
      const off = manager.subscribe((m) => {
        if (m.t === "session" && m.session.id === id && m.session.status === status) {
          off();
          resolve();
        }
      });
    });

  const create = (prompt = "hello", cwd = "/tmp/project") => createNow(manager, { cwd, prompt, model: "fake-model" });
  return { llm, manager, events, statuses, waitStatus, create };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settle(manager: SessionManager, id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = manager.get(id);
    if (s && FINAL.includes(s.status)) return;
    await Bun.sleep(1);
  }
  throw new Error(`session ${id} did not settle: ${manager.get(id)?.status}`);
}

describe("SessionManager", () => {
  test("create: root in-place session, runs the prompt and ends done", async () => {
    const seenCwd: string[] = [];
    const toolsFactory = ({ cwd }: { cwd: string }): AgentTool<any>[] => {
      seenCwd.push(cwd);
      return [];
    };
    const { llm, manager, statuses, waitStatus, create } = setup({ toolsFactory });
    llm.reply({ text: ["Hi there.\n", "Second line"] });

    const meta = create("Fix the bug\nin parser.ts", "/work/repo");
    expect(meta).toMatchObject({
      parentId: null,
      title: "Fix the bug",
      repoRoot: "/work/repo",
      cwd: "/work/repo",
      branch: null,
      isolation: "in-place",
      // New sessions default to Auto (user decision 2026-11-24).
      permissionMode: "auto",
      model: { connectionId: "local", modelId: "fake-model" },
    });
    expect(seenCwd).toEqual(["/work/repo"]);

    await waitStatus(meta.id, "done");
    expect(statuses(meta.id)).toEqual(["queued", "running", "done"]);
    expect(manager.get(meta.id)?.recap).toBe("Hi there.\nSecond line");
    expect(manager.list().map((s) => s.id)).toEqual([meta.id]);

    const snapshot = manager.snapshot(meta.id);
    expect(snapshot.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(snapshot[0]).toMatchObject({ role: "user", text: "Fix the bug\nin parser.ts" });
    expect(snapshot[1]).toMatchObject({ role: "assistant", text: "Hi there.\nSecond line" });
    expect(llm.calls).toHaveLength(1);
  });

  test("create validates input", async () => {
    const { manager } = setup();
    await expect(manager.create({ cwd: "", prompt: "x", model: "m" })).rejects.toMatchObject({ code: "cwd_required" });
    await expect(manager.create({ cwd: "/a", prompt: " ", model: "m" })).rejects.toMatchObject({ code: "prompt_required" });
    await expect(manager.create({ cwd: "/a", prompt: "x" })).rejects.toMatchObject({ code: "no_model" });
    await expect(manager.create({ cwd: 5 as unknown as string, prompt: "x", model: "m" })).rejects.toMatchObject({
      code: "cwd_required",
    });
    expect(manager.list()).toEqual([]);
  });

  test("streams thinking and text deltas, then the final message", async () => {
    const { llm, events, waitStatus, create } = setup();
    llm.reply({ thinking: ["let me ", "think"], text: ["Hel", "lo", "!"] });
    const { id } = create();
    await waitStatus(id, "done");

    const stream = events.filter((e) => e.t === "streamStart" || e.t === "delta" || e.t === "message");
    expect(stream).toEqual([
      { t: "message", id, message: expect.objectContaining({ role: "user", text: "hello" }) },
      { t: "streamStart", id },
      { t: "delta", id, kind: "thinking", delta: "let me " },
      { t: "delta", id, kind: "thinking", delta: "think" },
      { t: "delta", id, kind: "text", delta: "Hel" },
      { t: "delta", id, kind: "text", delta: "lo" },
      { t: "delta", id, kind: "text", delta: "!" },
      {
        t: "message",
        id,
        message: expect.objectContaining({ role: "assistant", text: "Hello!", thinking: "let me think", toolCalls: [] }),
      },
    ]);
  });

  test("tool calls produce toolStart and toolResult messages", async () => {
    const params = Type.Object({ text: Type.String() });
    const echo: AgentTool<typeof params> = {
      name: "echo",
      label: "Echo",
      description: "echo text",
      parameters: params,
      execute: async (_id, params) => ({ content: [{ type: "text", text: `echo: ${params.text}` }], details: {} }),
    };
    const { manager, events, waitStatus } = setup({
      toolsFactory: () => [echo],
      streamFn: toolThenText(),
    });
    // A tool the permission rules do not know: bypass, so this test sees only the events.
    const { id } = createNow(manager, { cwd: "/p", prompt: "use echo", model: "m", permissionMode: "bypass" });
    await waitStatus(id, "done");

    expect(events).toContainEqual({ t: "toolStart", id, toolCallId: "call-1", name: "echo", args: { text: "hi" } });
    expect(manager.snapshot(id).map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(manager.snapshot(id)[2]).toMatchObject({ role: "toolResult", text: "echo: hi", isError: false });
  });

  test("LLM error ends the session with status error and a code, raw text as detail", async () => {
    const { llm, manager, statuses, waitStatus, events, create } = setup();
    llm.reply({ error: "model failed to load" });
    const { id } = create();
    await waitStatus(id, "error");

    expect(statuses(id)).toEqual(["queued", "running", "error"]);
    const error: UserError = { code: "llm_error", detail: "model failed to load" };
    expect(manager.get(id)?.error).toEqual(error);
    const last = events.filter((e) => e.t === "message").at(-1);
    expect(last).toMatchObject({ message: { role: "assistant", error } });
  });

  test("an unreachable LLM server is reported as llm_unreachable with its URL", async () => {
    const { llm, manager, waitStatus, create } = setup();
    llm.reply({ error: "Connection error." });
    const { id } = create();
    await waitStatus(id, "error");
    expect(manager.get(id)?.error).toEqual({
      code: "llm_unreachable",
      params: { url: "http://llm.test/v1" },
      detail: "Connection error.",
    });
  });

  test("a run that throws is reported as error, not left running", async () => {
    const { manager, waitStatus } = setup({
      streamFn: () => {
        throw new Error("boom");
      },
    });
    const { id } = createNow(manager, { cwd: "/p", prompt: "x", model: "m" });
    await waitStatus(id, "error");
    expect(manager.get(id)?.error).toEqual({ code: "llm_error", detail: "boom" });
    expect(manager.snapshot(id).at(-1)).toMatchObject({ role: "assistant", error: { code: "llm_error", detail: "boom" } });
  });

  test("abort stops a running session", async () => {
    const { llm, manager, statuses, waitStatus, create } = setup();
    llm.reply({ text: ["partial"], hang: true });
    const { id } = create();
    await waitStatus(id, "running");
    await llm.waitForCall(1);

    manager.abort(id);
    await waitStatus(id, "stopped");
    expect(statuses(id)).toEqual(["queued", "running", "stopped"]);
    expect(manager.snapshot(id).at(-1)).toMatchObject({ role: "assistant", error: { code: "aborted" } });
    expect(manager.get(id)?.error).toBeUndefined();
  });

  test("a stopped session can be prompted again and keeps its history", async () => {
    const { llm, manager, waitStatus, create } = setup();
    llm.reply({ hang: true }, { text: ["second answer"] });
    const { id } = create("first");
    await llm.waitForCall(1);
    manager.abort(id);
    await waitStatus(id, "stopped");

    manager.prompt(id, "second");
    await waitStatus(id, "done");
    expect(manager.get(id)?.recap).toBe("second answer");
    const userTexts = llm.calls[1]!.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(userTexts).toEqual(["first", "second"]);
  });

  test("prompt while running is delivered as a follow-up in the same run", async () => {
    const { llm, manager, statuses, waitStatus, create } = setup();
    const gate = deferred();
    llm.reply({ text: ["one"], gate: gate.promise }, { text: ["two"] });
    const { id } = create("first");
    await llm.waitForCall(1);

    manager.prompt(id, "also this");
    gate.resolve();
    await waitStatus(id, "done");

    expect(llm.calls).toHaveLength(2);
    expect(statuses(id)).toEqual(["queued", "running", "done"]);
    expect(manager.snapshot(id).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(manager.get(id)?.recap).toBe("two");
  });

  test("a relative cwd is made absolute when the session is created", () => {
    const { manager } = setup();
    const meta = createNow(manager, { cwd: "some/dir", prompt: "x", model: "m" });
    expect(meta.cwd).toBe(`${process.cwd()}/some/dir`);
    expect(meta.repoRoot).toBe(meta.cwd);
  });

  test("a follow-up saves the finished turn before its own reply", async () => {
    const saved: SessionRecord[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => void saved.push(r),
      delete: async () => {},
    };
    const { llm, manager, waitStatus, create } = setup({ store });
    const gate = deferred();
    llm.reply({ text: ["one"], gate: gate.promise }, { hang: true });
    const { id } = create("first");
    await llm.waitForCall(1);
    manager.prompt(id, "also this");
    gate.resolve();
    await llm.waitForCall(2);
    await Bun.sleep(1);

    // The follow-up was saved as soon as it was queued (CHIP-023: a restart keeps it).
    expect(saved[1]!.messages.map((m) => m.role)).toEqual(["user", "user"]);
    // The follow-up's reply is still running, but the first turn is already on disk.
    expect(saved).toHaveLength(3);
    expect(saved[2]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    manager.abort(id);
    await waitStatus(id, "stopped");
    await Bun.sleep(1);
    expect(saved).toHaveLength(4);
    expect(saved[3]!.status).toBe("stopped");
  });

  test("runs at most 2 sessions at once, the rest wait as queued", async () => {
    const { llm, manager, events, waitStatus, create } = setup();
    const gates = [deferred(), deferred(), deferred()];
    llm.reply(...gates.map((g, i) => ({ text: [`answer ${i}`], gate: g.promise })));

    let running = 0;
    let maxRunning = 0;
    manager.subscribe((m) => {
      if (m.t !== "session") return;
      running = manager.list().filter((s) => s.status === "running").length;
      maxRunning = Math.max(maxRunning, running);
    });

    const a = create("a");
    const b = create("b");
    const c = create("c");
    await llm.waitForCall(2);
    expect(manager.get(a.id)?.status).toBe("running");
    expect(manager.get(b.id)?.status).toBe("running");
    expect(manager.get(c.id)?.status).toBe("queued");
    expect(llm.calls).toHaveLength(2);

    gates[0]!.resolve();
    await waitStatus(a.id, "done");
    await waitStatus(c.id, "running");
    gates[1]!.resolve();
    gates[2]!.resolve();
    await waitStatus(b.id, "done");
    await waitStatus(c.id, "done");

    expect(maxRunning).toBe(2);
    expect(llm.calls).toHaveLength(3);
    const cStatuses = events.flatMap((e) => (e.t === "session" && e.session.id === c.id ? [e.session.status] : []));
    expect(cStatuses[0]).toBe("queued");
    expect(cStatuses).toContain("running");
  });

  test("respects a custom concurrency limit", async () => {
    const { llm, manager, create } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    llm.reply({ gate: gate.promise });
    const a = create("a");
    const b = create("b");
    await llm.waitForCall(1);
    expect(manager.get(b.id)?.status).toBe("queued");
    gate.resolve();
    await settle(manager, a.id);
    await settle(manager, b.id);
    expect(manager.get(b.id)?.status).toBe("done");
  });

  test("abort of a queued session stops it without calling the LLM", async () => {
    const { llm, manager, statuses, create } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    llm.reply({ gate: gate.promise });
    const a = create("a");
    const b = create("b");
    await llm.waitForCall(1);

    manager.abort(b.id);
    expect(manager.get(b.id)?.status).toBe("stopped");
    gate.resolve();
    await settle(manager, a.id);
    await Bun.sleep(5);
    expect(llm.calls).toHaveLength(1);
    expect(statuses(b.id)).toEqual(["queued", "stopped"]);
  });

  test("delete of a running session aborts it, frees the slot and tells clients", async () => {
    const deleted: string[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async () => {},
      delete: async (id: string) => void deleted.push(id),
    };
    const { llm, manager, events, waitStatus, create } = setup({ maxConcurrent: 1, store });
    llm.reply({ hang: true }, { text: ["b done"] });
    const a = create("a");
    const b = create("b");
    await llm.waitForCall(1);

    await manager.delete(a.id);
    expect(manager.get(a.id)).toBeUndefined();
    expect(events).toContainEqual({ t: "sessionDeleted", id: a.id });
    expect(deleted).toEqual([a.id]);
    await waitStatus(b.id, "done");
    expect(manager.list().map((s) => s.id)).toEqual([b.id]);
    // Nothing about the deleted session after its sessionDeleted event.
    const after = events.slice(events.findIndex((e) => e.t === "sessionDeleted"));
    expect(after.some((e) => "id" in e && e.id === a.id && e.t !== "sessionDeleted")).toBe(false);
    expect(after.some((e) => e.t === "session" && e.session.id === a.id)).toBe(false);
  });

  test("saves the session record to the store after each run", async () => {
    const saved: SessionRecord[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => void saved.push(r),
      delete: async () => {},
    };
    const { llm, waitStatus, create } = setup({ store });
    llm.reply({ text: ["saved reply"] });
    const { id } = create();
    await waitStatus(id, "done");
    await Bun.sleep(1);

    // A checkpoint when the turn starts, then the finished run.
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ id, status: "running" });
    expect(saved[0]!.messages.map((m) => m.role)).toEqual(["user"]);
    expect(saved[1]).toMatchObject({ id, status: "done", recap: "saved reply" });
    expect(saved[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("unknown session ids throw", () => {
    const { manager } = setup();
    const unknown = expect.objectContaining({ code: "unknown_session", params: { id: "nope" } });
    expect(() => manager.prompt("nope", "x")).toThrow(unknown);
    expect(() => manager.abort("nope")).toThrow(unknown);
    expect(() => manager.snapshot("nope")).toThrow(unknown);
  });

  test("a failed turn reaches clients before a queued follow-up runs", async () => {
    const gate = deferred();
    const llm = createFakeLlm();
    let call = 0;
    const { manager, events, waitStatus } = setup({
      streamFn: async (model, context, options) => {
        if (++call === 1) {
          await gate.promise;
          throw new Error("first failed");
        }
        return llm.streamFn(model, context, options);
      },
    });
    llm.reply({ text: ["recovered"] });
    const { id } = createNow(manager, { cwd: "/p", prompt: "one", model: "m" });
    await Bun.sleep(1);
    manager.prompt(id, "two");
    gate.resolve();
    await waitStatus(id, "done");

    const assistants = events.flatMap((e) => (e.t === "message" && e.message.role === "assistant" ? [e.message] : []));
    expect(assistants).toEqual([
      expect.objectContaining({ error: { code: "llm_error", detail: "first failed" } }),
      expect.objectContaining({ text: "recovered" }),
    ]);
  });

  test("keeps the folder path and the user text exactly as given", async () => {
    const { llm, manager, waitStatus } = setup();
    const { id, cwd } = createNow(manager, { cwd: "/tmp/repo ", prompt: "    indented()\nnext()", model: "m" });
    expect(cwd).toBe("/tmp/repo ");
    await waitStatus(id, "done");
    manager.prompt(id, "  second  ");
    await waitStatus(id, "running");
    await waitStatus(id, "done");
    const users = llm.calls[1]!.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual(["    indented()\nnext()", "  second  "]);
    expect(() => manager.prompt(id, " \n ")).toThrow(expect.objectContaining({ code: "text_required" }));
  });

  test("a slow save does not hold the next queued session", async () => {
    const saveGate = deferred();
    const store = {
      load: async () => [] as SessionRecord[],
      save: () => saveGate.promise,
      delete: async () => {},
    };
    const { manager, waitStatus, create } = setup({ store, maxConcurrent: 1 });
    const a = create("a");
    const b = create("b");
    // a's saves hang, yet b gets the slot as soon as a's run ends.
    await waitStatus(b.id, "running");
    expect(manager.get(a.id)?.status).toBe("running");
    saveGate.resolve();
    await waitStatus(a.id, "done");
    await waitStatus(b.id, "done");
  });

  test("the final status is announced only after the run is saved", async () => {
    const order: string[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => {
        await Bun.sleep(2);
        order.push(`saved ${r.status}`);
      },
      delete: async () => {},
    };
    const { manager, waitStatus, create } = setup({ store });
    manager.subscribe((m) => {
      if (m.t === "session" && m.session.status === "done") order.push("announced done");
    });
    const { id } = create();
    await waitStatus(id, "done");
    expect(order).toEqual(["saved running", "saved done", "announced done"]);
  });

  test("a failed final save turns the session into save_failed instead of done", async () => {
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => {
        if (r.status === "done") throw new Error("ENOSPC");
      },
      delete: async () => {},
    };
    const { manager, statuses, waitStatus, create } = setup({ store });
    const { id } = create();
    await waitStatus(id, "error");
    expect(statuses(id)).toEqual(["queued", "running", "error"]);
    expect(manager.get(id)?.error).toEqual({ code: "save_failed", params: { id }, detail: "ENOSPC" });
  });

  test("until the final save lands, init still shows the run as running", async () => {
    const gate = deferred();
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => {
        if (r.status === "done") await gate.promise;
      },
      delete: async () => {},
    };
    const { manager, events, waitStatus, create } = setup({ store });
    const { id } = create();
    while (!events.some((e) => e.t === "message" && e.message.role === "assistant")) await Bun.sleep(1);
    await Bun.sleep(5);
    expect(manager.get(id)?.status).toBe("running");
    gate.resolve();
    await waitStatus(id, "done");
  });

  test("a run that ends while its delete fails is saved afterwards", async () => {
    const saved: SessionRecord[] = [];
    const gate = deferred();
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => void saved.push(r),
      delete: async () => {
        await gate.promise;
        throw new Error("EACCES");
      },
    };
    const { llm, manager, create } = setup({ store });
    llm.reply({ hang: true });
    const { id } = create();
    await llm.waitForCall(1);
    const deleting = manager.delete(id);
    await settle(manager, id);
    gate.resolve();
    await expect(deleting).rejects.toMatchObject({ code: "delete_failed" });
    await Bun.sleep(1);
    const last = saved.findLast((r) => r.id === id)!;
    expect(last.status).toBe("stopped");
    expect(last.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("an absolute cwd with `link/..` is kept for the filesystem to resolve", () => {
    const { manager } = setup();
    expect(createNow(manager, { cwd: "/work/link/../repo", prompt: "x", model: "m" }).cwd).toBe("/work/link/../repo");
  });

  test("a session waiting for a slot is saved with its prompt", async () => {
    const saved: SessionRecord[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => void saved.push(r),
      delete: async () => {},
    };
    const { llm, manager, create } = setup({ store, maxConcurrent: 1 });
    llm.reply({ hang: true });
    create("first");
    await llm.waitForCall(1);
    const b = create("second");
    await Bun.sleep(1);
    const record = saved.findLast((r) => r.id === b.id);
    expect(record).toMatchObject({ status: "queued", messages: [{ role: "user", content: "second" }] });

    manager.abort(b.id);
    await Bun.sleep(1);
    // The prompt stays in the transcript without a reply (CHIP-023: `resume` continues with it).
    expect(saved.findLast((r) => r.id === b.id)).toMatchObject({ status: "stopped", messages: [{ role: "user", content: "second" }] });
    expect(manager.snapshot(b.id)).toMatchObject([{ role: "user", text: "second" }]);
    await manager.shutdown();
  });

  test("a failed delete of a queued session leaves it stopped, not queued forever", async () => {
    const store = {
      load: async () => [] as SessionRecord[],
      save: async () => {},
      delete: async () => {
        throw new Error("EACCES");
      },
    };
    const { llm, manager, create } = setup({ store, maxConcurrent: 1 });
    llm.reply({ hang: true });
    create("first");
    await llm.waitForCall(1);
    const b = create("second");
    await expect(manager.delete(b.id)).rejects.toMatchObject({ code: "delete_failed" });
    expect(manager.get(b.id)?.status).toBe("stopped");
    await manager.shutdown();
  });

  test("a failed store delete keeps the session so the delete can be retried", async () => {
    let fail = true;
    const store = {
      load: async () => [] as SessionRecord[],
      save: async () => {},
      delete: async () => {
        if (fail) throw new Error("EACCES");
      },
    };
    const { manager, events, waitStatus, create } = setup({ store });
    const { id } = create();
    await waitStatus(id, "done");

    await expect(manager.delete(id)).rejects.toMatchObject({ code: "delete_failed", params: { id }, detail: "EACCES" });
    expect(manager.get(id)).toBeDefined();
    expect(events.some((e) => e.t === "sessionDeleted")).toBe(false);

    fail = false;
    await manager.delete(id);
    expect(manager.get(id)).toBeUndefined();
    expect(events).toContainEqual({ t: "sessionDeleted", id });
  });

  test("a reply without text clears the old recap", async () => {
    const { llm, manager, waitStatus, create } = setup();
    llm.reply({ text: ["first answer"] }, { thinking: ["only thinking"] });
    const { id } = create();
    await waitStatus(id, "done");
    expect(manager.get(id)?.recap).toBe("first answer");
    manager.prompt(id, "again");
    await waitStatus(id, "running");
    await waitStatus(id, "done");
    expect(manager.get(id)?.recap).toBe("");
  });

  test("store operations of a session run in order: delete waits for a pending save", async () => {
    const ops: string[] = [];
    const saveGate = deferred();
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => {
        ops.push(`save-start ${r.status}`);
        await saveGate.promise;
        ops.push("save-end");
      },
      delete: async () => void ops.push("delete"),
    };
    const { manager, events, create } = setup({ store });
    const { id } = create();
    // The run is over (its reply is out); its final save waits behind the pending one.
    while (!events.some((e) => e.t === "message" && e.message.role === "assistant")) await Bun.sleep(1);
    await Bun.sleep(5);
    expect(ops).toEqual(["save-start running"]);

    const deleted = manager.delete(id);
    await Bun.sleep(1);
    expect(ops).toEqual(["save-start running"]);
    saveGate.resolve();
    await deleted;
    expect(ops).toEqual(["save-start running", "save-end", "save-start done", "save-end", "delete"]);
  });

  test("shutdown aborts runs, waits for saves and refuses new work", async () => {
    const saved: string[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => {
        await Bun.sleep(5);
        saved.push(r.status);
      },
      delete: async () => {},
    };
    const { llm, manager, create } = setup({ store });
    llm.reply({ hang: true });
    const { id } = create();
    await llm.waitForCall(1);

    const done = manager.shutdown();
    await expect(manager.create({ cwd: "/p", prompt: "late", model: "m", inPlace: true })).rejects.toMatchObject({
      code: "shutting_down",
    });
    expect(() => manager.prompt(id, "late")).toThrow(expect.objectContaining({ code: "shutting_down" }));
    await done;
    expect(manager.get(id)?.status).toBe("stopped");
    expect(saved).toEqual(["running", "stopped"]);
  });

  test("makeRecap keeps the first non-empty lines", () => {
    expect(makeRecap("\n a \n\nb\nc\nd")).toBe("a\nb\nc");
    expect(makeRecap("x".repeat(400))).toHaveLength(300);
  });
});

/** A streamFn that first calls the `echo` tool, then answers with text. */
function toolThenText(): FakeLlm["streamFn"] {
  const llm = createFakeLlm();
  let call = 0;
  return async (model, context, options) => {
    call++;
    if (call > 1) return llm.streamFn(model, context, options);
    const { createAssistantMessageEventStream } = await import("@mariozechner/pi-ai");
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "toolCall" as const, id: "call-1", name: "echo", arguments: { text: "hi" } }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse" as const,
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
      stream.end();
    });
    return stream;
  };
}

describe("SessionManager.rename", () => {
  test("broadcasts the new title, keeps updatedAt and survives a restart", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { SessionStore } = await import("./store.ts");
    const dir = await mkdtemp(join(tmpdir(), "rename-"));
    try {
      const store = new SessionStore<SessionRecord>(dir);
      const { llm, manager, events, waitStatus, create } = setup({ store });
      llm.reply({ text: ["ok"] });
      const { id } = create("first title");
      await waitStatus(id, "done");
      const before = manager.get(id)!;

      events.length = 0;
      await manager.rename(id, "  New\nname \r\n here  ");
      const renamed = manager.get(id)!;
      expect(renamed.title).toBe("New name   here");
      expect(renamed.updatedAt).toBe(before.updatedAt);
      expect(events).toEqual([{ t: "session", session: renamed }]);

      // Same title again: nothing to tell.
      await manager.rename(id, "New name   here");
      expect(events).toHaveLength(1);
      await manager.shutdown();

      const reborn = new SessionManager({ modelFactory: (m) => localModel(m, 4096, "http://llm.test/v1"), store });
      await reborn.restore();
      expect(reborn.get(id)?.title).toBe("New name   here");
      await reborn.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("unknown sessions, sessions being deleted and empty titles are refused with codes", async () => {
    const gate = deferred();
    const store = {
      load: async () => [] as SessionRecord[],
      save: async () => {},
      delete: async () => gate.promise,
    };
    const { manager, events, waitStatus, create } = setup({ store });
    await expect(manager.rename("nope", "x")).rejects.toMatchObject({ code: "unknown_session", params: { id: "nope" } });

    const { id } = create("keep me");
    await waitStatus(id, "done");
    for (const title of ["", "   ", "\n\r\n", 42 as unknown as string, undefined as unknown as string]) {
      await expect(manager.rename(id, title)).rejects.toMatchObject({ code: "title_required" });
    }
    expect(manager.get(id)?.title).toBe("keep me");

    events.length = 0;
    const deleting = manager.delete(id);
    await expect(manager.rename(id, "late")).rejects.toMatchObject({ code: "unknown_session", params: { id } });
    gate.resolve();
    await deleting;
    expect(events).toEqual([{ t: "sessionDeleted", id }]);
  });

  test("a failed save reports save_failed; the title stays and goes out with the next save", async () => {
    let fail = false;
    const saved: SessionRecord[] = [];
    const store = {
      load: async () => [] as SessionRecord[],
      save: async (r: SessionRecord) => {
        if (fail) throw new Error("ENOSPC");
        saved.push(r);
      },
      delete: async () => {},
    };
    const { llm, manager, waitStatus, create } = setup({ store });
    const { id } = create("old");
    await waitStatus(id, "done");

    fail = true;
    await expect(manager.rename(id, "new")).rejects.toMatchObject({ code: "save_failed", params: { id }, detail: "ENOSPC" });
    expect(manager.get(id)?.title).toBe("new");

    // The same rename again retries the save.
    fail = false;
    await manager.rename(id, "new");
    expect(saved.at(-1)).toMatchObject({ id, title: "new" });

    llm.reply({ text: ["again"] });
    manager.prompt(id, "more");
    await waitStatus(id, "running");
    await waitStatus(id, "done");
    expect(saved.at(-1)).toMatchObject({ id, title: "new" });
  });

  test("refused after shutdown", async () => {
    const { manager, waitStatus, create } = setup();
    const { id } = create();
    await waitStatus(id, "done");
    await manager.shutdown();
    await expect(manager.rename(id, "x")).rejects.toMatchObject({ code: "shutting_down" });
  });
});

test("a rename during a run's final save keeps the saved outcome", async () => {
  const saved: SessionRecord[] = [];
  const finalSaveStarted = deferred();
  const releaseFinalSave = deferred();
  const store = {
    load: async () => [] as SessionRecord[],
    save: async (r: SessionRecord) => {
      if (r.status === "done") {
        finalSaveStarted.resolve();
        await releaseFinalSave.promise;
      }
      saved.push(r);
    },
    delete: async () => {},
  };
  const { llm, manager, waitStatus, create } = setup({ store });
  llm.reply({ text: ["answer"] });
  const { id } = create("old");
  await finalSaveStarted.promise;
  // The run ended, but `done` shows only after the save: the session still says `running`.
  expect(manager.get(id)?.status).toBe("running");
  const renaming = manager.rename(id, "renamed");
  releaseFinalSave.resolve();
  await renaming;
  await waitStatus(id, "done");
  expect(saved.at(-1)).toMatchObject({ id, title: "renamed", status: "done", recap: "answer" });
});

test("aborting a follow-up queued during a run's final save leaves the session stopped, on disk too", async () => {
  const saved: SessionRecord[] = [];
  const finalSaveStarted = deferred();
  const releaseFinalSave = deferred();
  let gateDone = true;
  const store = {
    load: async () => [] as SessionRecord[],
    save: async (r: SessionRecord) => {
      if (gateDone && r.status === "done") {
        gateDone = false;
        finalSaveStarted.resolve();
        await releaseFinalSave.promise;
      }
      saved.push(r);
    },
    delete: async () => {},
  };
  const { llm, manager, waitStatus, create } = setup({ store, maxConcurrent: 1 });
  llm.reply({ text: ["answer"] }, { hang: true });
  const a = create("a");
  const b = create("b");
  await finalSaveStarted.promise;
  await waitStatus(b.id, "running");
  // The only slot is taken: the follow-up waits in the queue, then is aborted.
  manager.prompt(a.id, "more");
  expect(manager.get(a.id)?.status).toBe("queued");
  manager.abort(a.id);
  releaseFinalSave.resolve();
  await Bun.sleep(5);
  expect(manager.get(a.id)?.status).toBe("stopped");
  expect(saved.filter((r) => r.id === a.id).at(-1)?.status).toBe("stopped");
  manager.abort(b.id);
  await manager.shutdown();
});

test("a rename that saves the outcome a failed final save could not clears save_failed", async () => {
  const finalSaveStarted = deferred();
  const releaseFinalSave = deferred();
  let failFinal = true;
  const saved: SessionRecord[] = [];
  const store = {
    load: async () => [] as SessionRecord[],
    save: async (r: SessionRecord) => {
      if (failFinal && r.status === "done") {
        failFinal = false;
        finalSaveStarted.resolve();
        await releaseFinalSave.promise;
        throw new Error("EIO");
      }
      saved.push(r);
    },
    delete: async () => {},
  };
  const { llm, manager, create } = setup({ store });
  llm.reply({ text: ["answer"] });
  const { id } = create("old");
  await finalSaveStarted.promise;
  const renaming = manager.rename(id, "renamed");
  releaseFinalSave.resolve();
  await renaming;
  await Bun.sleep(5);
  expect(saved.at(-1)).toMatchObject({ id, title: "renamed", status: "done" });
  expect(manager.get(id)).toMatchObject({ title: "renamed", status: "done", recap: "answer" });
  expect(manager.get(id)?.error).toBeUndefined();
});

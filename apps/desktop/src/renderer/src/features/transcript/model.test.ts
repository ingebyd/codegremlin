import { describe, expect, it } from "vitest";
import { toolCallKey, type ChatMessage, type ToolCallState } from "@code-gremlin/client";
import { historyItems, outputLines, reuseItems, streamingItems, toolCallView, transcriptItems, withChipStop, withParentNote, withPermission, withSessionError, type TranscriptItem } from "./model";

const user = (text: string): ChatMessage => ({ role: "user", text, timestamp: 0 });
const reply = (over: Partial<Extract<ChatMessage, { role: "assistant" }>> = {}): ChatMessage => ({
  role: "assistant",
  text: "",
  thinking: "",
  toolCalls: [],
  timestamp: 0,
  ...over,
});

describe("transcriptItems", () => {
  it("orders a turn: user, reasoning, text, tool calls; results fold into their calls", () => {
    const call: ToolCallState = { key: toolCallKey(1, "a"), id: "a", messageIndex: 1, name: "read", args: { path: "x.ts" }, status: "done", result: "1" };
    const items = transcriptItems({
      messages: [
        user("hi"),
        reply({ thinking: "hmm", text: "Reading", toolCalls: [{ id: "a", name: "read", args: { path: "x.ts" } }] }),
        { role: "toolResult", toolCallId: "a", toolName: "read", text: "1", isError: false, timestamp: 0 },
        reply({ text: "Done" }),
      ],
      streaming: null,
      toolCalls: { [call.key]: call },
    });
    expect(items.map((i) => [i.kind, i.key])).toEqual([
      ["user", "m0"],
      ["thinking", "m1-thinking"],
      ["text", "m1-text"],
      ["tool", call.key],
      ["text", "m3-text"],
    ]);
  });

  it("skips empty text and reasoning of a finished reply", () => {
    const items = transcriptItems({ messages: [reply({ text: "  ", thinking: "\n" })], streaming: null, toolCalls: {} });
    expect(items).toEqual([]);
  });

  it("streams the next reply: reasoning when there is some, text with the caret even when empty", () => {
    const base = { messages: [user("hi")], toolCalls: {} };
    expect(transcriptItems({ ...base, streaming: { text: "", thinking: "" } }).slice(1)).toEqual([{ kind: "text", key: "m1-text", text: "", live: true }]);
    expect(transcriptItems({ ...base, streaming: { text: "Hel", thinking: "Plan" } }).slice(1)).toEqual([
      { kind: "thinking", key: "m1-thinking", text: "Plan", live: true },
      { kind: "text", key: "m1-text", text: "Hel", live: true },
    ]);
  });

  it("ends a failed reply with the turn error and a stopped one with the stopped line", () => {
    const failed = transcriptItems({ messages: [reply({ error: { code: "llm_error", detail: "500" } })], streaming: null, toolCalls: {} });
    expect(failed).toEqual([{ kind: "turnError", key: "m0-error", error: { code: "llm_error", detail: "500" } }]);
    const stopped = transcriptItems({ messages: [reply({ text: "Part", error: { code: "aborted" } })], streaming: null, toolCalls: {} });
    expect(stopped.map((i) => i.kind)).toEqual(["text", "stopped"]);
  });

  it("shows a call the client has no state for as failed", () => {
    const items = transcriptItems({ messages: [reply({ toolCalls: [{ id: "z", name: "bash", args: { command: "ls" } }] })], streaming: null, toolCalls: {} });
    expect(items).toMatchObject([{ kind: "tool", call: { name: "bash", subject: "ls", status: "error" } }]);
  });
});

describe("withSessionError", () => {
  const text: TranscriptItem = { kind: "text", key: "m0-text", text: "Done", live: false };
  it("adds an error only the session carries (a reply that could not be saved)", () => {
    expect(withSessionError([text], { status: "error", error: { code: "save_failed", params: { id: "s" } } }).at(-1)).toEqual({
      kind: "turnError",
      key: "session-error",
      error: { code: "save_failed", params: { id: "s" } },
    });
  });
  it("does not repeat the reply's own error, a stop, a healthy session or one that streams again", () => {
    const failed: TranscriptItem = { kind: "turnError", key: "m0-error", error: { code: "llm_error" } };
    expect(withSessionError([failed], { status: "error", error: { code: "llm_error" } })).toEqual([failed]);
    expect(withSessionError([text], { status: "error", error: { code: "aborted" } })).toEqual([text]);
    expect(withSessionError([text], { status: "done" })).toEqual([text]);
    expect(withSessionError([text], undefined)).toEqual([text]);
    const live: TranscriptItem = { kind: "text", key: "m1-text", text: "", live: true };
    expect(withSessionError([live], { status: "error", error: { code: "save_failed" } })).toEqual([live]);
  });
});

describe("withSessionError after a deleted chip's report (CHIP-028)", () => {
  const report: TranscriptItem = {
    kind: "taskReport",
    key: "m2",
    at: 2,
    report: { kind: "taskReport", taskId: "c1", title: "C", status: "deleted", branch: null, recap: "" },
  };
  it("keeps the turn's own error, adds the session's one before the report", () => {
    const failed: TranscriptItem = { kind: "turnError", key: "m1-error", error: { code: "llm_error" } };
    expect(withSessionError([failed, report], { status: "error", error: { code: "llm_error" } })).toEqual([failed, report]);
    const text: TranscriptItem = { kind: "text", key: "m1-text", text: "Done", live: false };
    expect(withSessionError([text, report], { status: "error", error: { code: "save_failed" } }).map((i) => i.key)).toEqual(["m1-text", "session-error", "m2"]);
  });
});

describe("toolCallView", () => {
  it("shows the command of bash, the whole of a multi-line one when expanded", () => {
    expect(toolCallView({ name: "bash", args: { command: "pnpm test" }, status: "running" })).toEqual({
      name: "bash",
      subject: "pnpm test",
      details: [],
      subjectArg: { name: "command", text: "pnpm test" },
      status: "running",
    });
    expect(toolCallView({ name: "bash", args: { command: "sleep 9", timeout: 5 }, status: "running" }).details).toEqual([{ name: "timeout", text: "5" }]);
    expect(toolCallView({ name: "bash", args: { command: "cd a\nls" }, status: "running" })).toMatchObject({
      subject: "cd a",
      details: [{ name: "command", text: "cd a\nls" }],
    });
  });

  it("shows the path of file tools, the range of a partial read, the texts of write and edit", () => {
    // BRW-155: the action and its command or server id.
    expect(toolCallView({ name: "dev_server", args: { action: "start", command: "pnpm dev", cwd: "web", port: 5173 }, status: "running" })).toMatchObject({
      subject: "start pnpm dev",
      details: [
        { name: "cwd", text: "web" },
        { name: "port", text: "5173" },
      ],
      subjectArg: { name: "command", text: "pnpm dev" },
    });
    expect(toolCallView({ name: "dev_server", args: { action: "logs", id: "dev-1" }, status: "done" }).subject).toBe("logs dev-1");
    expect(toolCallView({ name: "dev_server", args: { action: "list" }, status: "done" }).subject).toBe("list");
    expect(toolCallView({ name: "read", args: { path: "a.ts" }, status: "done" }).subject).toBe("a.ts");
    expect(toolCallView({ name: "read", args: { path: "a.ts", offset: 10, limit: 21 }, status: "done" }).subject).toBe("a.ts:10-30");
    expect(toolCallView({ name: "read", args: { path: "a.ts", offset: 10 }, status: "done" }).subject).toBe("a.ts:10-");
    expect(toolCallView({ name: "read", args: { path: "a.ts", offset: 10, limit: 21 }, status: "done" }).details).toEqual([
      { name: "offset", text: "10" },
      { name: "limit", text: "21" },
    ]);
    expect(toolCallView({ name: "write", args: { path: "b.ts", content: "x" }, status: "done" })).toMatchObject({
      subject: "b.ts",
      details: [{ name: "content", text: "x" }],
    });
    expect(toolCallView({ name: "edit", args: { path: "c.ts", old: "a", new: "b" }, status: "done" }).details).toEqual([
      { name: "old", text: "a" },
      { name: "new", text: "b" },
    ]);
  });

  it("shows other tools' arguments as JSON", () => {
    expect(toolCallView({ name: "grep", args: { q: "x", n: 2 }, status: "done" }).subject).toBe('{"q":"x","n":2}');
  });

  it("takes the exit code of a failed bash command from the daemon's last line", () => {
    const view = toolCallView({ name: "bash", args: { command: "false" }, status: "error", result: "oops\n\nCommand exited with code 2" });
    expect(view.exitCode).toBe(2);
    expect(view.output).toBe("oops\n\nCommand exited with code 2");
    expect(toolCallView({ name: "bash", args: {}, status: "error", result: "Command timed out" }).exitCode).toBeUndefined();
  });
});

describe("outputLines", () => {
  it("paints error lines of a failed call and drops the exit line", () => {
    expect(outputLines("error: a\nhint: b\n\nCommand exited with code 1", true)).toEqual([
      { text: "error: a", error: true },
      { text: "hint: b", error: false },
    ]);
  });

  it("drops the line break at the end of the output", () => {
    expect(outputLines("ls: x: No such file\n\n\nCommand exited with code 1", true)).toEqual([{ text: "ls: x: No such file", error: false }]);
    expect(outputLines("a\nb\n", false).map((l) => l.text)).toEqual(["a", "b"]);
  });

  it("paints nothing in a successful call", () => {
    expect(outputLines("error: not really", false)).toEqual([{ text: "error: not really", error: false }]);
  });
});

describe("reuseItems", () => {
  it("keeps the objects of unchanged items and takes the changed ones", () => {
    const call = (status: "running" | "done"): ToolCallState => ({ key: toolCallKey(0, "a"), id: "a", messageIndex: 0, name: "bash", args: { command: "ls" }, status });
    const build = (status: "running" | "done", streamed: string) =>
      transcriptItems({
        messages: [user("hi"), reply({ toolCalls: [{ id: "a", name: "bash", args: { command: "ls" } }] })],
        streaming: { text: streamed, thinking: "" },
        toolCalls: { [toolCallKey(1, "a")]: { ...call(status), key: toolCallKey(1, "a"), messageIndex: 1 } },
      });
    const first = build("running", "He");
    const second = reuseItems(first, build("running", "Hello"));
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).not.toBe(first[2]);
    const third = reuseItems(second, build("done", "Hello"));
    expect(third[1]).not.toBe(second[1]);
    expect(third[2]).toBe(second[2]);
  });
});

describe("history and stream", () => {
  it("are the transcript split in two: finished messages and the live tail", () => {
    const t = { messages: [user("hi"), reply({ text: "a" })], toolCalls: {}, streaming: { text: "b", thinking: "" } };
    expect([...historyItems(t), ...streamingItems(t.messages.length, t.streaming)]).toEqual(transcriptItems(t));
    expect(streamingItems(2, null)).toEqual([]);
  });
});

describe("chips", () => {
  const start = (id: string, title: string): ChatMessage => reply({ toolCalls: [{ id, name: "start_task", args: { title, brief: "b" } }] });
  const started = (id: string, title: string, chip: string): ToolCallState => ({
    key: toolCallKey(0, id),
    id,
    messageIndex: 0,
    name: "start_task",
    args: { title, brief: "b" },
    status: "done",
    result: `Started task "${title}" (id ${chip}) on branch agent/x, worktree /w.`,
  });

  it("joins consecutive start_task calls into one table with the chips' ids; a failed one stays a row", () => {
    const calls = [started("a", "A", "c1"), { ...started("b", "B", "c2"), key: toolCallKey(0, "b") }, { ...started("c", "C", "c3"), key: toolCallKey(0, "c"), status: "error" as const, result: "boom" }];
    const msg = reply({ toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })) });
    const items = transcriptItems({ messages: [msg], streaming: null, toolCalls: Object.fromEntries(calls.map((c) => [c.key, c])) });
    expect(items.map((i) => i.kind)).toEqual(["chips", "tool"]);
    expect(items[0]).toMatchObject({ chips: [{ id: "c1", title: "A" }, { id: "c2", title: "B" }] });
    // A title with «(id …)» in it does not fool the id.
    const tricky = { ...started("a", "Fix (id X) on main", "real-id") };
    expect(transcriptItems({ messages: [start("a", "Fix (id X) on main")], streaming: null, toolCalls: { [tricky.key]: tricky } })[0]).toMatchObject({
      chips: [{ id: "real-id" }],
    });
    // A running call has no id yet.
    const running = transcriptItems({ messages: [start("a", "A")], streaming: null, toolCalls: { [toolCallKey(0, "a")]: { ...started("a", "A", "c1"), status: "running", result: undefined } } });
    expect(running[0]).toMatchObject({ kind: "chips", chips: [{ title: "A" }] });
    expect(running[0]?.kind === "chips" && running[0].chips[0]!.id).toBeUndefined();
  });

  it("origins: the parent's brief and messages, chip reports, resume", () => {
    const items = transcriptItems({
      messages: [
        { role: "user", text: "brief", timestamp: 1, origin: { kind: "parent", parentId: "p" } },
        { role: "user", text: "more", timestamp: 2, origin: { kind: "parent", parentId: "p" } },
        { role: "user", text: "[task]", timestamp: 3, origin: { kind: "taskReport", taskId: "c", title: "T", status: "done", branch: "agent/t", recap: "ok" } },
        { role: "user", text: "continue", timestamp: 4, origin: { kind: "resume" } },
      ],
      streaming: null,
      toolCalls: {},
    });
    expect(items.map((i) => [i.kind, (i as { first?: boolean }).first])).toEqual([
      ["brief", true],
      ["brief", false],
      ["taskReport", undefined],
      ["resumed", undefined],
    ]);
  });

  it("a stopped chip: calls the stop cut are «прерван», then the chip's divider instead of «Ход остановлен»", () => {
    const calls: ToolCallState[] = [
      { key: toolCallKey(0, "a"), id: "a", messageIndex: 0, name: "bash", args: { command: "sleep 9" }, status: "error", result: "(no output)\n\nCommand aborted" },
      { key: toolCallKey(0, "b"), id: "b", messageIndex: 0, name: "read", args: { path: "x" }, status: "error" },
      { key: toolCallKey(0, "c"), id: "c", messageIndex: 0, name: "read", args: { path: "y" }, status: "done", result: "1" },
    ];
    const t = { messages: [reply({ toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })), error: { code: "aborted" }, timestamp: 7 })], streaming: null, toolCalls: Object.fromEntries(calls.map((c) => [c.key, c])) };
    const chip = transcriptItems(t, { chip: true });
    expect(chip.map((i) => (i.kind === "tool" ? `tool:${!!i.call.interrupted}` : i.kind))).toEqual(["tool:true", "tool:true", "tool:false", "chipStopped"]);
    // As the daemon writes it: the cut call's reply, its abort result, then an empty stopped reply.
    const daemonWay = transcriptItems(
      {
        messages: [
          { role: "user", text: "b", timestamp: 0, origin: { kind: "parent", parentId: "p" } },
          reply({ toolCalls: [{ id: "a", name: "bash", args: { command: "sleep 9" } }] }),
          { role: "toolResult", toolCallId: "a", toolName: "bash", text: "(no output)\n\nCommand aborted", isError: true, timestamp: 0 },
          reply({ error: { code: "aborted" }, timestamp: 9 }),
        ],
        streaming: null,
        toolCalls: { [toolCallKey(1, "a")]: { ...calls[0]!, key: toolCallKey(1, "a"), messageIndex: 1 } },
      },
      { chip: true },
    );
    expect(daemonWay.map((i) => (i.kind === "tool" ? `tool:${!!i.call.interrupted}` : i.kind))).toEqual(["brief", "tool:true", "chipStopped"]);
    expect(chip.at(-1)).toMatchObject({ at: 7 });
    const root = transcriptItems(t);
    expect(root.map((i) => (i.kind === "tool" ? `tool:${!!i.call.interrupted}` : i.kind))).toEqual(["tool:false", "tool:false", "tool:false", "stopped"]);
  });

  it("CHIP-030: the stopped reply keeps who stopped it; a stopped chip without one gets the session's divider", () => {
    const stop = { reason: "user" as const, at: 42 };
    const marked = transcriptItems({ messages: [reply({ error: { code: "aborted" }, stop, timestamp: 7 })], streaming: null, toolCalls: {} }, { chip: true });
    expect(marked.at(-1)).toEqual({ kind: "chipStopped", key: "m0-stopped", at: 42, stop });
    const chip = { parentId: "p", status: "stopped" as const, stop: { reason: "restart" as const, at: 50 } };
    // The reply has its divider already.
    expect(withChipStop(marked, chip)).toBe(marked);
    // Stopped in the queue or by a crash: the brief never got a stopped reply.
    const cut: ToolCallState = { key: toolCallKey(1, "a"), id: "a", messageIndex: 1, name: "bash", args: { command: "x" }, status: "error" };
    const brief = transcriptItems(
      {
        messages: [{ role: "user", text: "b", timestamp: 0, origin: { kind: "parent", parentId: "p" } }, reply({ toolCalls: [{ id: "a", name: "bash", args: { command: "x" } }] })],
        streaming: null,
        toolCalls: { [cut.key]: cut },
      },
      { chip: true },
    );
    const withStop = withChipStop(brief, chip);
    expect(withStop.map((i) => (i.kind === "tool" ? `tool:${!!i.call.interrupted}` : i.kind))).toEqual(["brief", "tool:true", "chipStopped"]);
    expect(withStop.at(-1)).toEqual({ kind: "chipStopped", key: "chip-stop", at: 50, stop: chip.stop });
    // A divider of an earlier turn does not count for the last one.
    const earlier = [...marked, { kind: "resumed" as const, key: "r", at: 60 }];
    expect(withChipStop(earlier, chip).at(-1)).toMatchObject({ kind: "chipStopped", key: "chip-stop" });
    // The same stop's divider, followed by a prompt the stop left unread: no second divider.
    const unread = [...marked, { kind: "user" as const, key: "u", text: "later" }];
    expect(withChipStop(unread, { parentId: "p", status: "stopped", stop })).toBe(unread);
    // Not stopped, no stop info, or a root session: nothing.
    expect(withChipStop(brief, { ...chip, status: "done" })).toBe(brief);
    expect(withChipStop(brief, { parentId: "p", status: "stopped" })).toBe(brief);
    expect(withChipStop(brief, { ...chip, parentId: null })).toBe(brief);
  });

  it("the note «Итог хода уйдёт» ends a chip's turn under way only", () => {
    expect(withParentNote([], { parentId: "p", status: "running" })).toEqual([{ kind: "parentNote", key: "parent-note", parentId: "p" }]);
    expect(withParentNote([], { parentId: "p", status: "done" })).toEqual([]);
    expect(withParentNote([], { parentId: null, status: "running" })).toEqual([]);
  });

  it("a pending permission request ends the items in place of its running call (CONN-038)", () => {
    const request = { id: "r1", toolCallId: "c2", tool: "bash", args: { command: "ls" }, dangerous: false, reasons: [], project: "/p", at: 0 };
    const tool = (key: string, status: "running" | "done"): TranscriptItem => ({ kind: "tool", key, call: toolCallView({ name: "bash", args: { command: "ls" }, status }) });
    const items = [tool("1:c2", "done"), tool("3:c1", "done"), tool("3:c2", "running")];
    expect(withPermission(items, { status: "waiting", permissionRequest: request }).map((i) => i.key)).toEqual(["1:c2", "3:c1", "permission-r1"]);
    expect(withPermission(items, { status: "running", permissionRequest: request })).toBe(items);
    expect(withPermission(items, { status: "waiting" })).toBe(items);
  });
});

describe("the role switch answer hides the later calls of its reply (ROLE-199)", () => {
  const keyed = (i: number, calls: { id: string; name: string; args: unknown }[], status: (n: number) => ToolCallState["status"]) => {
    const seen = new Map<string, number>();
    return calls.map((c, n) => {
      const nth = seen.get(c.id) ?? 0;
      seen.set(c.id, nth + 1);
      const key = toolCallKey(i, c.id, nth);
      return [key, { key, id: c.id, messageIndex: i, name: c.name, args: c.args, status: status(n) } as ToolCallState] as const;
    });
  };
  const calls = [
    { id: "", name: "role_switch", args: { role: "coder", reason: "fix" } },
    { id: "", name: "start_task", args: { title: "Chip A", brief: "do it" } },
    { id: "", name: "propose_chip", args: { title: "Chip B", brief: "later" } },
  ];

  it("a blank call id still hides the chips and proposals not run yet", () => {
    const state = Object.fromEntries(keyed(1, calls, () => "running"));
    const items = historyItems({ messages: [user("go"), reply({ toolCalls: calls })], toolCalls: state }, { roleSwitchCall: "" });
    expect(items.some((i) => i.kind === "chips" || i.kind === "chipProposal")).toBe(false);
  });

  it("only the last reply with the call: an older reply that used the same id keeps its rows", () => {
    const old = [
      { id: "x", name: "role_switch", args: { role: "pm", reason: "plan" } },
      { id: "y", name: "bash", args: { command: "ls -la" } },
    ];
    const now = [{ id: "x", name: "role_switch", args: { role: "coder", reason: "fix" } }];
    // The older reply's calls were left without results (a stopped turn): «running» to the client.
    const state = Object.fromEntries([...keyed(1, old, () => "running"), ...keyed(3, now, () => "running")]);
    const items = historyItems({ messages: [user("a"), reply({ toolCalls: old }), user("b"), reply({ toolCalls: now })], toolCalls: state }, { roleSwitchCall: "x" });
    expect(items.some((i) => i.kind === "tool" && i.call.name === "bash")).toBe(true);
  });
});

describe("a subagent's permission card (REL-220)", () => {
  it("ends the items by itself: no call of the session with the same id is hidden or given the card", () => {
    const tool = (key: string, status: "running" | "done"): TranscriptItem => ({ kind: "tool", key, call: toolCallView({ name: "bash", args: { command: "ls" }, status }) });
    const items = [tool("1:c1", "done"), tool("3:c2", "running")];
    const subagent = { id: "s1", name: "Шмыг" };
    const request = { id: "r1", toolCallId: "c2", tool: "bash", args: { command: "ls" }, dangerous: false, reasons: [], project: "/p", at: 0, subagent };
    expect(withPermission(items, { status: "waiting", permissionRequest: request }).map((i) => i.key)).toEqual(["1:c1", "3:c2", "permission-r1"]);
    // A script call of the subagent's whose id a running script of the session has: that block gets no card.
    const script: TranscriptItem = { kind: "script", key: "4:c3", call: toolCallView({ name: "script", args: { code: "x" }, status: "running" }), code: "x", calls: [] };
    const nested = { ...request, toolCallId: "c3.1", parentToolCallId: "c3" };
    const out = withPermission([...items, script], { status: "waiting", permissionRequest: nested });
    expect(out.map((i) => i.key)).toEqual(["1:c1", "3:c2", "4:c3", "permission-r1"]);
    expect(out[2]).toBe(script);
    // The session's own script call still gets its card in its block.
    const own = withPermission([...items, script], { status: "waiting", permissionRequest: { ...nested, subagent: undefined } });
    expect(own.map((i) => i.key)).toEqual(["1:c1", "3:c2", "4:c3"]);
  });
});

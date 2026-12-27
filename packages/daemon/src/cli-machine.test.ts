// Machine mode of the CLI (CLI-235): `--json` and `--json-stream` output, exit codes, `--timeout`, denials instead of
// prompts, `--role`, `--model` and `--mode`. A real daemon server with a fake streamFn, never a real LLM.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalText, main, parseCli, runCli, type CliCommand } from "./cli.ts";
import { DaemonStartError } from "./cli-daemon.ts";
import { jsonLine, MachineReport, QUESTION_DENIED_TEXT, type MachineResult } from "./cli-machine.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { SessionMeta } from "./protocol.ts";
import { ROLE_SWITCH_TOOL } from "./roles.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

type RunCommand = Exclude<CliCommand, { kind: "help" | "version" }>;

describe("parseCli: machine flags", () => {
  test("--json, --json-stream and --timeout go with a run; a new session asks by default", () => {
    expect(parseCli(["--cwd", "/p", "--json", "t"], "/").command).toEqual({ kind: "create", cwd: "/p", task: "t", model: undefined, permissionMode: "ask", machine: "json" });
    expect(parseCli(["--cwd", "/p", "--json-stream", "--mode", "bypass", "t"], "/").command).toMatchObject({ machine: "stream", permissionMode: "bypass" });
    expect(parseCli(["--session", "s", "--json", "--timeout", "1.5", "go"], "/").command).toEqual({ kind: "prompt", session: "s", text: "go", machine: "json", timeoutSec: 1.5 });
    expect(parseCli(["--resume", "s", "--json-stream"], "/").command).toEqual({ kind: "resume", session: "s", machine: "stream" });
    // A time limit without machine mode: the readable stream as before, the session's mode the daemon's.
    expect(parseCli(["--cwd", "/p", "--timeout", "3", "t"], "/").command).toEqual({ kind: "create", cwd: "/p", task: "t", model: undefined, timeoutSec: 3 });
    expect(() => parseCli(["--cwd", "/p", "--json", "--json-stream", "t"], "/")).toThrow("use one of --json and --json-stream");
    expect(() => parseCli(["--list", "--json"], "/")).toThrow("--json works only with --cwd, --session or --resume");
    expect(() => parseCli(["--rules", "--json-stream"], "/")).toThrow("--json-stream works only with");
    expect(() => parseCli(["--compact", "s", "--timeout", "2"], "/")).toThrow("--timeout works only with");
    expect(() => parseCli(["--mcp-login", "x", "--json"], "/")).toThrow("--json works only with");
    for (const bad of ["0", "-1", "soon", "", "Infinity"]) expect(() => parseCli(["--cwd", "/p", `--timeout=${bad}`, "t"], "/")).toThrow("--timeout needs a number");
  });

  test("--role picks a known role of a new session; --model as before", () => {
    expect(parseCli(["--cwd", "/p", "--role", "reviewer", "--model", "m", "t"], "/").command).toEqual({ kind: "create", cwd: "/p", task: "t", model: "m", role: "reviewer" });
    expect(() => parseCli(["--cwd", "/p", "--role", "boss", "t"], "/")).toThrow("--role must be one of companion, coder");
    expect(() => parseCli(["--session", "s", "--role", "coder", "t"], "/")).toThrow("--role works only with --cwd");
  });
});

describe("MachineReport", () => {
  test("merges changed files by path, keeps chips as last seen, sums usage", () => {
    let printed = "";
    const r = new MachineReport("stream", (s) => void (printed += s));
    r.addChanges({ files: [{ path: "a", status: "added", added: 2, deleted: 0 }, { path: "b", status: "modified", added: 1, deleted: 1 }, { path: "c", status: "added", added: 1, deleted: 0 }], added: 4, deleted: 1 });
    r.addChanges({ files: [{ path: "a", status: "modified", added: 1, deleted: 1 }, { path: "b", status: "deleted", added: 0, deleted: 3 }, { path: "c", status: "deleted", added: 0, deleted: 1 }], added: 1, deleted: 5 });
    r.chip({ id: "c1", title: "Chip", status: "running", branch: "agent/c", recap: "" } as SessionMeta);
    r.chip({ id: "c1", title: "Chip", status: "done", branch: "agent/c", recap: "did it" } as SessionMeta);
    r.addUsage({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 });
    r.addUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 });
    r.error({ code: "llm_error", detail: "x" });
    r.error({ code: "llm_error", detail: "x" });
    const result = r.result(1);
    expect(result.changedFiles).toEqual([
      { path: "a", status: "added", added: 3, deleted: 1 },
      { path: "b", status: "deleted", added: 1, deleted: 4 },
    ]);
    expect(result.chips).toEqual([{ id: "c1", title: "Chip", status: "done", branch: "agent/c", recap: "did it", lengthCut: null }]);
    expect(result.usage).toEqual({ input: 2, output: 3, cacheRead: 3, cacheWrite: 4, totalTokens: 12 });
    expect(result.errors).toEqual([{ code: "llm_error", detail: "x" }]);
    expect(result.outcome).toBe("error");
    // Each change is an event; the chip's two statuses two events; the error once.
    expect(printed.trim().split("\n").map((l) => JSON.parse(l).type)).toEqual(["changes", "changes", "chip", "chip", "error"]);
  });

  test("jsonLine escapes C1 controls and line separators and stays valid JSON", () => {
    const line = jsonLine({ text: "a\x1b[2J\x9b b" });
    expect(line).toBe('{"text":"a\\u001b[2J\\u009b\\u2028b"}\n');
    expect(JSON.parse(line)).toEqual({ text: "a\x1b[2J\x9b b" });
  });
});

describe("runCli in machine mode", () => {
  let dir: string;
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;
  let output: string;
  let errors: string;
  const out = (s: string) => void (output += s);
  const err = (s: string) => void (errors += s);
  const run = (command: RunCommand) => runCli(command, { url: server.url, token: TEST_TOKEN, out, err });
  /** The whole CLI on argv against the test server. */
  const cli = (argv: string[]) => main([...argv, "--url", server.url], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, out, err });
  /** stdout of a `--json` run: exactly one object on one line. */
  const result = (): MachineResult => {
    const lines = output.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]!) as MachineResult;
  };
  const events = (): Record<string, unknown>[] =>
    output
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-machine-")));
    llm = createFakeLlm();
    manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"),
      toolsFactory: createTools,
      worktreesDir: join(dir, ".worktrees"),
      // As the daemon runs (index.ts): turns report their changed files.
      turnChanges: true,
    });
    server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }, { id: "other-model", contextWindow: 65_536 }] }),
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
    output = "";
    errors = "";
  });

  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await rm(dir, { recursive: true, force: true });
  });

  test("a reply cut by the length limit (POLISH-243): exit 0, lengthCut in --json, a lengthCut event in --json-stream, a line for people", async () => {
    llm.reply(
      { thinking: ["weighing it"], text: ["Sure"], length: true, usage: { output: 8192 } },
      { text: ["Half of the ans"], length: true, usage: { output: 300 } },
      { text: ["Done."] },
    );
    expect(await cli(["--cwd", ".", "--in-place", "--json", "go"])).toBe(0);
    const r = result();
    expect(r).toMatchObject({ outcome: "done", status: "done", text: "Sure", lengthCut: { tokens: 8192, reasoning: true } });
    const id = r.sessionId!;
    output = "";
    expect(await cli(["--session", id, "--json-stream", "continue"])).toBe(0);
    const stream = events();
    expect(stream.filter((e) => e.type === "lengthCut")).toEqual([{ type: "lengthCut", tokens: 300 }]);
    expect(stream.at(-1)).toMatchObject({ type: "result", lengthCut: { tokens: 300 } });
    // A turn that ends normally has none, in a readable run too.
    output = "";
    expect(await cli(["--session", id, "--json", "continue"])).toBe(0);
    expect(result().lengthCut).toBeNull();
  });

  test("a refused command keeps an earlier turn's cut out of its result (codex round 1)", async () => {
    llm.reply({ text: ["Half"], length: true, usage: { output: 10 } });
    expect(await cli(["--cwd", ".", "--in-place", "--json", "go"])).toBe(0);
    const id = result().sessionId!;
    output = "";
    expect(await cli(["--resume", id, "--json"])).toBe(2);
    expect(result()).toMatchObject({ errors: [{ code: "not_resumable" }], lengthCut: null });
  });

  test("a turn after the cut one clears it from the result (codex round 2)", () => {
    const r = new MachineReport("json", () => {});
    const meta = (status: SessionMeta["status"], extra: Partial<SessionMeta> = {}) => ({ id: "s", status, model: { connectionId: "c", modelId: "m" }, ...extra }) as SessionMeta;
    r.finished(meta("done", { lengthCut: { tokens: 5 } }));
    expect(r.result(0).lengthCut).toEqual({ tokens: 5 });
    r.meta(meta("running", { lengthCut: { tokens: 5 } }));
    expect(r.result(0).lengthCut).toBeNull();
  });

  test("a reply cut by the length limit in a readable run: the [cut] line says what and how to go on", async () => {
    llm.reply({ thinking: ["weighing it"], length: true, usage: { output: 8192 } });
    expect(await cli(["--cwd", ".", "--in-place", "go"])).toBe(0);
    const id = manager.list()[0]!.id;
    expect(output).toContain(`[cut] the reply hit the reply length limit (8192 tokens): the model spent the whole limit on reasoning. Continue: gremlin --session ${id} "continue"`);
  });

  test("exit 0, --json: one result object with the final answer, usage, role and model; nothing else on stdout", async () => {
    llm.reply(
      { text: ["Looking."], toolCalls: [{ name: "read", args: { path: "a.txt" } }], usage: { input: 10, output: 5, totalTokens: 15 } },
      { text: ["The answer\x1b[2J."], usage: { input: 20, output: 7, cacheRead: 3, totalTokens: 30 } },
    );
    await writeFile(join(dir, "a.txt"), "hello\n");
    const code = await cli(["--cwd", ".", "--in-place", "--json", "read a.txt"]);
    expect(code).toBe(0);
    const id = manager.list()[0]!.id;
    const r = result();
    expect(r).toEqual({
      sessionId: id,
      outcome: "done",
      exitCode: 0,
      status: "done",
      role: "coder",
      model: { connectionId: expect.any(String), modelId: "fake-model" },
      text: "The answer\x1b[2J.",
      changedFiles: [],
      chips: [],
      usage: { input: 30, output: 12, cacheRead: 3, cacheWrite: 0, totalTokens: 45 },
      denials: [],
      errors: [],
      lengthCut: null,
    });
    // The control character reaches stdout escaped by JSON, not raw.
    expect(output).not.toContain("\x1b");
    expect(errors).toBe("");
    expect(manager.get(id)!.origin).toBe("cli");
    // Machine mode asks by default (reads do not ask).
    expect(manager.get(id)!.permissionMode).toBe("ask");
  });

  test("--json-stream: NDJSON events as they come, the result last", async () => {
    llm.reply({ thinking: ["hmm"], text: ["Reading."], toolCalls: [{ name: "read", args: { path: "a.txt" } }] }, { text: ["Done", " reading."] });
    await writeFile(join(dir, "a.txt"), "hello\n");
    const code = await run({ kind: "create", cwd: dir, task: "read it", inPlace: true, machine: "stream" });
    expect(code).toBe(0);
    const id = manager.list()[0]!.id;
    const list = events();
    // Every line is one JSON object with a type.
    expect(list.every((e) => typeof e.type === "string")).toBe(true);
    expect(list[0]).toEqual({ type: "session", sessionId: id });
    expect(list.filter((e) => e.type !== "status" && e.type !== "result")).toEqual([
      { type: "session", sessionId: id },
      { type: "thinking", delta: "hmm" },
      { type: "text", delta: "Reading." },
      { type: "tool", name: "read", args: { path: "a.txt" } },
      { type: "toolResult", name: "read", ok: true, text: expect.stringContaining("hello") },
      { type: "text", delta: "Done" },
      { type: "text", delta: " reading." },
    ]);
    expect(list.filter((e) => e.type === "status").at(-1)).toEqual({ type: "status", status: "done" });
    const last = list.at(-1)!;
    expect(last).toMatchObject({ type: "result", sessionId: id, outcome: "done", exitCode: 0, status: "done", text: "Done reading." });
    expect(errors).toBe("");
  });

  test("exit 1: an agent error is in errors and on stderr", async () => {
    llm.reply({ error: "model crashed" });
    const code = await run({ kind: "create", cwd: dir, task: "t", inPlace: true, machine: "json" });
    expect(code).toBe(1);
    const r = result();
    expect(r).toMatchObject({ outcome: "error", exitCode: 1, status: "error", text: "", denials: [] });
    // The reply's error and the session's are the same one: listed once.
    expect(r.errors).toEqual([{ code: "llm_error", detail: "model crashed" }]);
    expect(errors).toBe("error: llm_error\n  detail: model crashed\n");
  });

  test("CLI-251: a text alone runs in the current folder: a new worktree, or the folder itself with --in-place", async () => {
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).exitCode).toBe(0);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    llm.reply({ text: ["one"] });
    expect(await cli(["what is this"])).toBe(0);
    expect(output).toContain("one");
    const fresh = manager.list()[0]!;
    expect(fresh.cwd).toStartWith(join(dir, ".worktrees"));

    output = "";
    llm.reply({ text: ["two"] });
    expect(await cli(["--in-place", "--json", "what is this"])).toBe(0);
    const r = result();
    expect(r).toMatchObject({ outcome: "done", exitCode: 0, text: "two" });
    expect(manager.list().find((s) => s.id === r.sessionId)?.cwd).toBe(dir);

    output = "";
    errors = "";
    expect(await cli(["--json", "reveiw"])).toBe(2);
    expect(result()).toMatchObject({ sessionId: null, outcome: "bad_arguments", exitCode: 2, errors: [{ code: "bad_arguments" }] });
    expect(errors).toEndWith("Help: gremlin --help\n");
    expect(manager.list()).toHaveLength(2);
  });

  test("exit 2: bad arguments, an unknown session, a missing folder, an unknown connection print a result too", async () => {
    expect(await cli(["--cwd", ".", "--json", "--timeout", "never", "t"])).toBe(2);
    expect(result()).toMatchObject({ sessionId: null, outcome: "bad_arguments", exitCode: 2, status: null, errors: [{ code: "bad_arguments", detail: "--timeout needs a number of seconds above 0" }] });
    expect(errors).toContain("gremlin: --timeout needs a number");

    output = "";
    expect(await cli(["--session", "nope", "--json-stream", "go"])).toBe(2);
    expect(events().at(-1)).toMatchObject({ type: "result", outcome: "bad_arguments", errors: [{ code: "unknown_session", params: { id: "nope" } }] });

    output = "";
    expect(await cli(["--cwd", "missing", "--json", "t"])).toBe(2);
    expect(result()).toMatchObject({ outcome: "bad_arguments", errors: [{ code: "cwd_not_folder" }] });

    output = "";
    errors = "";
    expect(await cli(["--cwd", ".", "--in-place", "--connection", "nope", "--json", "t"])).toBe(2);
    expect(result()).toMatchObject({ outcome: "bad_arguments", errors: [{ code: "unknown_connection", params: { id: "nope" } }] });
    expect(errors).toContain("unknown_connection");
    expect(llm.calls).toHaveLength(0);
  });

  test("exit 3: a denied permission with its reason, and a turn that did not end done", async () => {
    llm.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "x\n" } }] }, { error: "gave up" });
    const code = await run({ kind: "create", cwd: dir, task: "write a.txt", inPlace: true, permissionMode: "ask", machine: "json" });
    expect(code).toBe(3);
    const r = result();
    expect(r).toMatchObject({ outcome: "denied", exitCode: 3, status: "error" });
    expect(r.denials).toEqual([
      {
        kind: "permission",
        sessionId: r.sessionId!,
        requestId: expect.any(String),
        reason: "no_user",
        tool: "write",
        args: { path: "a.txt", content: "x\n" },
        dangerous: false,
        reasons: [expect.objectContaining({ code: expect.any(String) })],
      },
    ]);
    expect(errors).toContain("gremlin: denied permission for write (no one answers in a CLI run; widen the rights with --mode auto|bypass or --answer)");
    // The daemon got the denial: nothing was written, the model read a refusal.
    expect(existsSync(join(dir, "a.txt"))).toBe(false);
    const refusal = llm.calls[1]!.messages.find((m) => m.role === "toolResult");
    expect(refusal).toMatchObject({ isError: true });
  });

  test("a denied permission in a turn that still ended done is exit 0, the denial listed; --mode auto does not ask for an edit", async () => {
    llm.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "x\n" } }] }, { text: ["I could not write it."] });
    expect(await run({ kind: "create", cwd: dir, task: "write a.txt", inPlace: true, permissionMode: "ask", machine: "json" })).toBe(0);
    const r = result();
    expect(r).toMatchObject({ outcome: "done", text: "I could not write it." });
    expect(r.denials).toHaveLength(1);

    output = "";
    errors = "";
    llm.reply({ toolCalls: [{ name: "write", args: { path: "b.txt", content: "y\n" } }] }, { text: ["Written."] });
    expect(await cli(["--cwd", ".", "--in-place", "--mode", "auto", "--json", "write b.txt"])).toBe(0);
    expect(result()).toMatchObject({ outcome: "done", denials: [], text: "Written." });
    expect(existsSync(join(dir, "b.txt"))).toBe(true);
  });

  test("--answer once is honored in machine mode; --answer deny is a denial of its own kind", async () => {
    llm.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "x\n" } }] }, { text: ["ok"] });
    expect(await run({ kind: "create", cwd: dir, task: "w", inPlace: true, permissionMode: "ask", answer: "once", machine: "json" })).toBe(0);
    expect(result().denials).toEqual([]);
    expect(existsSync(join(dir, "a.txt"))).toBe(true);

    output = "";
    llm.reply({ toolCalls: [{ name: "write", args: { path: "b.txt", content: "x\n" } }] }, { error: "stuck" });
    expect(await run({ kind: "create", cwd: dir, task: "w2", inPlace: true, permissionMode: "ask", answer: "deny", machine: "json" })).toBe(3);
    expect(result().denials).toMatchObject([{ kind: "permission", reason: "answer_deny" }]);
  });

  test("a question to the user gets «no one can answer» as its answer, and is listed", async () => {
    llm.reply({ toolCalls: [{ name: "ask_user", args: { question: "Which file?", options: ["a", "b"] } }] }, { text: ["I picked a."] });
    const code = await run({ kind: "create", cwd: dir, task: "pick", inPlace: true, machine: "stream" });
    expect(code).toBe(0);
    const list = events();
    const denied = list.find((e) => e.type === "denied");
    expect(denied).toMatchObject({ kind: "question", reason: "no_user", question: "Which file?", options: ["a", "b"] });
    const { type: _type, ...denial } = denied!;
    expect(list.at(-1)).toMatchObject({ type: "result", outcome: "done", denials: [denial] });
    // The model read the reason as the answer.
    const answer = llm.calls[1]!.messages.find((m) => m.role === "toolResult");
    expect(JSON.stringify(answer)).toContain(QUESTION_DENIED_TEXT.slice(0, 40));
    expect(errors).toContain('gremlin: denied question "Which file?" (no one answers in a CLI run)');
  });

  test("a role switch to a wider role gets no; with an error after it the exit is 3", async () => {
    llm.reply({ toolCalls: [{ name: ROLE_SWITCH_TOOL, args: { role: "coder", reason: "needs edits" } }] }, { error: "cannot go on" });
    const code = await cli(["--cwd", ".", "--in-place", "--role", "reviewer", "--json", "fix it"]);
    expect(code).toBe(3);
    const r = result();
    expect(r).toMatchObject({ role: "reviewer", outcome: "denied", denials: [{ kind: "roleSwitch", reason: "no_user", from: "reviewer", to: "coder", agentReason: "needs edits" }] });
    expect(manager.list()[0]!.role).toBe("reviewer");
  });

  test("exit 4: --timeout stops the turn; the session is stopped", async () => {
    llm.reply({ text: ["never"], hang: true });
    const started = Date.now();
    const code = await run({ kind: "create", cwd: dir, task: "slow", inPlace: true, machine: "json", timeoutSec: 0.3 });
    expect(code).toBe(4);
    expect(Date.now() - started).toBeLessThan(5000);
    const r = result();
    expect(r).toMatchObject({ outcome: "timeout", exitCode: 4, status: "stopped", errors: [{ code: "timeout", params: { seconds: 0.3 } }] });
    expect(manager.get(r.sessionId!)!.status).toBe("stopped");
    expect(errors).toContain("gremlin: timeout after 0.3s: stopping the session");
  });

  test("--timeout in the readable mode: the same stop, a line in the stream, exit 4", async () => {
    llm.reply({ text: ["never"], hang: true });
    const code = await run({ kind: "create", cwd: dir, task: "slow", inPlace: true, timeoutSec: 0.2 });
    expect(code).toBe(4);
    expect(output).toContain("[timeout after 0.2s: stopping the session]");
    expect(output).toContain("[stopped] slow");
  });

  test("exit 5: no daemon at the address, or none could be started", async () => {
    expect(await main(["--cwd", dir, "--json", "--url", "ws://127.0.0.1:1", "t"], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, out, err })).toBe(5);
    expect(result()).toMatchObject({ outcome: "daemon_unreachable", exitCode: 5, errors: [{ code: "daemon_unreachable", params: { url: "ws://127.0.0.1:1" } }] });
    expect(errors).toContain("cannot connect to the daemon");

    output = "";
    const failing = async (): Promise<never> => {
      throw new DaemonStartError("daemon_start_failed", { log: "x.log" });
    };
    expect(await main(["--cwd", dir, "--json-stream", "t"], { baseDir: dir, env: {}, out, err, ensure: failing })).toBe(5);
    expect(events()).toEqual([{ type: "error", code: "daemon_start_failed", params: { log: "x.log" } }, expect.objectContaining({ type: "result", outcome: "daemon_unreachable", errors: [{ code: "daemon_start_failed", params: { log: "x.log" } }] })]);
    // Without machine mode the codes stay as they were.
    output = "";
    expect(await main(["--cwd", dir, "--url", "ws://127.0.0.1:1", "t"], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, out, err })).toBe(2);
    expect(output).toBe("");
  });

  test("--role, --model and --mode reach the new session", async () => {
    llm.reply({ text: ["ok"] });
    expect(await cli(["--cwd", ".", "--in-place", "--role", "reviewer", "--model", "other-model", "--mode", "bypass", "--json", "look"])).toBe(0);
    const s = manager.list()[0]!;
    expect(s).toMatchObject({ role: "reviewer", permissionMode: "bypass", model: { modelId: "other-model" } });
    expect(result()).toMatchObject({ role: "reviewer", model: { modelId: "other-model" } });
  });

  test("--session with --json: the result of the new turn only, its usage only", async () => {
    llm.reply({ text: ["first"], usage: { output: 4, totalTokens: 4 } }, { text: ["second"], usage: { output: 6, totalTokens: 6 } });
    expect(await run({ kind: "create", cwd: dir, task: "one", inPlace: true })).toBe(0);
    const id = manager.list()[0]!.id;
    output = "";
    expect(await cli(["--session", id, "--json", "two"])).toBe(0);
    expect(result()).toMatchObject({ sessionId: id, outcome: "done", status: "done", text: "second", usage: { output: 6, totalTokens: 6 } });
  });

  test("REL-240: the last reply wins; an empty one does not keep an earlier progress note", async () => {
    await writeFile(join(dir, "a.txt"), "hello\n");
    llm.reply({ text: ["Progress: reading a.txt now."], toolCalls: [{ name: "read", args: { path: "a.txt" } }] }, { text: [""] });
    expect(await run({ kind: "create", cwd: dir, task: "read it", inPlace: true, machine: "json" })).toBe(0);
    expect(result()).toMatchObject({ outcome: "done", text: "" });
  });

  test("REL-240: the empty reply right after turn_summary keeps the answer of the reply that called it", async () => {
    llm.reply(
      { text: ["The answer is 42."], toolCalls: [{ name: "turn_summary", args: { changed: "Answered the question." } }] },
      { text: [""] },
    );
    expect(await run({ kind: "create", cwd: dir, task: "answer", inPlace: true, machine: "json" })).toBe(0);
    expect(result()).toMatchObject({ outcome: "done", text: "The answer is 42." });
  });

  test("REL-240: the exception is narrow: a tool after the summary call, or an earlier reply, does not count", async () => {
    await writeFile(join(dir, "a.txt"), "hello\n");
    // An earlier note, then a reply without text that calls turn_summary: nothing to keep.
    llm.reply(
      { text: ["Draft: still working."], toolCalls: [{ name: "read", args: { path: "a.txt" } }] },
      { toolCalls: [{ name: "turn_summary", args: { changed: "Read a.txt." } }] },
      { text: [""] },
    );
    expect(await run({ kind: "create", cwd: dir, task: "one", inPlace: true, machine: "json" })).toBe(0);
    expect(result()).toMatchObject({ text: "" });
  });

  test("REL-240 codex round 1: only a successful turn_summary as the latest tool result keeps the text", async () => {
    await writeFile(join(dir, "a.txt"), "hello\n");
    // turn_summary, then another tool in the same reply: the draft is not the answer.
    llm.reply({ text: ["{\"draft\": true}"], toolCalls: [{ name: "turn_summary", args: { changed: "Done." } }, { name: "read", args: { path: "a.txt" } }] }, { text: [""] });
    expect(await run({ kind: "create", cwd: dir, task: "one", inPlace: true, machine: "json" })).toBe(0);
    expect(result()).toMatchObject({ text: "" });
  });

  test("REL-240 codex round 1: a failed turn_summary keeps nothing", async () => {
    llm.reply({ text: ["{\"draft\": true}"], toolCalls: [{ name: "turn_summary", args: { wrong: 1 } }] }, { text: [""] });
    expect(await run({ kind: "create", cwd: dir, task: "two", inPlace: true, machine: "json" })).toBe(0);
    expect(result()).toMatchObject({ text: "" });
  });

  test("finalText: the rule on its own", () => {
    expect(finalText("now", false, "before")).toBe("now");
    expect(finalText("now", true, "before")).toBe("now");
    expect(finalText("  ", false, "before")).toBe("");
    expect(finalText("", true, "before")).toBe("before");
    expect(finalText("", true, " ")).toBe("");
  });

  test("changed files of the run's turns, from a git work tree", async () => {
    await writeFile(join(dir, "old.txt"), "old\n");
    await gitOk(dir, ["init", "-q", "-b", "main"]);
    await gitOk(dir, ["add", "-A"]);
    await gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
    llm.reply({ toolCalls: [{ name: "write", args: { path: "new.txt", content: "a\nb\n" } }] }, { text: ["Wrote new.txt."] });
    expect(await run({ kind: "create", cwd: dir, task: "write", inPlace: true, permissionMode: "bypass", machine: "json" })).toBe(0);
    expect(result().changedFiles).toEqual([{ path: "new.txt", status: "added", added: 2, deleted: 0 }]);
  });
});

describe("codex round 1", () => {
  let output: string;
  let errors: string;
  const io = { out: (s: string) => void (output += s), err: (s: string) => void (errors += s) };
  beforeEach(() => {
    output = "";
    errors = "";
  });

  test("--timeout above the timer limit is refused; after `--` --json is the task's word", async () => {
    expect(() => parseCli(["--cwd", "/p", "--timeout", "2147484", "t"], "/")).toThrow("--timeout must be at most 2147483 seconds");
    expect(parseCli(["--cwd", "/p", "--timeout", "2147483", "t"], "/").command).toMatchObject({ timeoutSec: 2147483 });
    // A bad human-mode command with --json after `--`: no JSON on stdout.
    expect(await main(["--cwd", "", "--", "--json"], { baseDir: "/", env: {}, ...io })).toBe(2);
    expect(output).toBe("");
  });

  test("an unreadable data folder is exit 5 with a result", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-home-")));
    try {
      const file = join(dir, "not-a-folder");
      await writeFile(file, "x");
      expect(await main(["--cwd", dir, "--json", "--url", "ws://127.0.0.1:1", "t"], { baseDir: dir, env: { GREMLIN_HOME: file }, ...io })).toBe(5);
      expect(JSON.parse(output)).toMatchObject({ outcome: "daemon_unreachable", errors: [{ code: "daemon_unreachable", detail: expect.any(String) }] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--role to a daemon without roles is refused before anything is sent", async () => {
    const received: string[] = [];
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { t: string };
          received.push(msg.t);
          if (msg.t === "hello") {
            ws.send(JSON.stringify({ t: "init", protocolVersion: 45, sessions: [], models: [], defaultModel: null, llmUrl: "http://llm.test/v1", llmOnline: true, connections: [], permissionRules: { defaultMode: "ask", auto: { allow: [], deny: [] }, projects: [] } }));
          }
        },
      },
    });
    const dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-old-")));
    try {
      const code = await runCli({ kind: "create", cwd: dir, task: "t", role: "reviewer", permissionMode: "ask", machine: "json" }, { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, ...io });
      expect(code).toBe(1);
      expect(received).toEqual(["hello"]);
      expect(errors).toContain("this daemon is too old for --role");
      expect(JSON.parse(output)).toMatchObject({ outcome: "error", errors: [{ code: "daemon_too_old", params: { flags: ["--role"] } }] });
    } finally {
      fake.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("codex round 1 against the daemon", () => {
  let dir: string;
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;
  let output: string;
  let errors: string;
  const io = { out: (s: string) => void (output += s), err: (s: string) => void (errors += s) };

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-machine2-")));
    llm = createFakeLlm();
    manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: createTools });
    server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    output = "";
    errors = "";
  });
  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await rm(dir, { recursive: true, force: true });
  });

  test("Ctrl+C that stops a machine-mode turn is exit 130; a new session streams its running status", async () => {
    llm.reply({ text: ["never"], hang: true });
    const run = runCli({ kind: "create", cwd: dir, task: "slow", inPlace: true, machine: "stream" }, { url: server.url, token: TEST_TOKEN, ...io });
    await llm.waitForCall(1);
    process.emit("SIGINT");
    expect(await run).toBe(130);
    const list = output.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; status?: string });
    expect(list.filter((e) => e.type === "status").map((e) => e.status)).toContain("running");
    expect(list.at(-1)).toMatchObject({ type: "result", outcome: "interrupted", exitCode: 130, status: "stopped" });
  });

  test("a folder or session the command cannot start in is exit 2; continuing an idle session streams its statuses", async () => {
    // A folder that is not there.
    expect(await runCli({ kind: "create", cwd: join(dir, "missing"), task: "t", machine: "json" }, { url: server.url, token: TEST_TOKEN, ...io })).toBe(2);
    expect(JSON.parse(output)).toMatchObject({ outcome: "bad_arguments", errors: [{ code: "cwd_not_folder" }] });
    llm.reply({ text: ["one"] }, { text: ["two"] });
    output = "";
    expect(await runCli({ kind: "create", cwd: dir, task: "t", inPlace: true }, { url: server.url, token: TEST_TOKEN, ...io })).toBe(0);
    const id = manager.list()[0]!.id;
    output = "";
    expect(await runCli({ kind: "resume", session: id, machine: "json" }, { url: server.url, token: TEST_TOKEN, ...io })).toBe(2);
    expect(JSON.parse(output)).toMatchObject({ outcome: "bad_arguments", errors: [{ code: "not_resumable" }] });
    output = "";
    expect(await runCli({ kind: "prompt", session: id, text: "more", machine: "stream" }, { url: server.url, token: TEST_TOKEN, ...io })).toBe(0);
    const statuses = output.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; status?: string }).filter((e) => e.type === "status").map((e) => e.status);
    expect(statuses).toContain("running");
    expect(statuses.at(-1)).toBe("done");
  });

  test("a deleted file made again in the same run is modified", () => {
    const r = new MachineReport("json", () => {});
    r.addChanges({ files: [{ path: "x", status: "deleted", added: 0, deleted: 2 }], added: 0, deleted: 2 });
    r.addChanges({ files: [{ path: "x", status: "added", added: 3, deleted: 0 }], added: 3, deleted: 0 });
    expect(r.result(0).changedFiles).toEqual([{ path: "x", status: "modified", added: 3, deleted: 2 }]);
  });
});

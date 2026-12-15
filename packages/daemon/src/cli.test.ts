import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, escapeControl, formatError, formatPermissionRequest, formatRules, parseCli, resolveConnection, runCli } from "./cli.ts";
import { writeDaemonInfo } from "./daemon-info.ts";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { renderPrompt, systemPromptBuilder } from "./prompts/index.ts";
import { TOOL_GROUPS } from "./tool-groups.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

describe("parseCli", () => {
  test("--cwd resolves the folder against the base dir and joins the task words", () => {
    expect(parseCli(["--cwd", "proj", "fix", "it"], "/home/u")).toEqual({
      command: { kind: "create", cwd: "/home/u/proj", task: "fix it", model: undefined },
      url: undefined,
    });
    expect(parseCli(["--cwd", "a/../b", "t"], "/base/").command).toMatchObject({ cwd: "/base/a/../b" });
    expect(parseCli(["--cwd", "/p", "--in-place", "t"], "/").command).toEqual({ kind: "create", cwd: "/p", task: "t", model: undefined, inPlace: true });
    // An unset shell variable must not mean the current folder.
    expect(() => parseCli(["--cwd", "", "t"], "/base")).toThrow("--cwd needs a folder");
    expect(parseCli(["--cwd", "/p", "--connection", "lm", "t"], "/").command).toMatchObject({ kind: "create", connectionId: "lm" });
    expect(() => parseCli(["--cwd", "/p", "--connection", " ", "t"], "/")).toThrow("--connection needs an id");
    expect(() => parseCli(["--session", "s", "--connection", "lm", "t"], "/")).toThrow("--connection works only with --cwd");
    expect(() => parseCli(["--list", "--connection", "lm"], "/")).toThrow("--connection works only with --cwd");
    expect(parseCli(["--cwd", "/abs", "--model", "m", "--url", "ws://x", "task"], "/b")).toEqual({
      command: { kind: "create", cwd: "/abs", task: "task", model: "m" },
      url: "ws://x",
    });
  });

  test("permission options: --mode, --answer, --reply, --set-mode, --rules", () => {
    expect(parseCli(["--cwd", "/p", "--mode", "ask", "--answer", "always", "t"], "/").command).toEqual({
      kind: "create",
      cwd: "/p",
      task: "t",
      model: undefined,
      permissionMode: "ask",
      answer: "always",
    });
    expect(parseCli(["--session", "abc", "--answer", "deny", "go"], "/").command).toEqual({ kind: "prompt", session: "abc", text: "go", answer: "deny" });
    expect(parseCli(["--reply", "abc", "--request", "r1", "once"], "/").command).toEqual({ kind: "reply", session: "abc", requestId: "r1", decision: "once" });
    expect(() => parseCli(["--reply", "abc", "once"], "/")).toThrow("--reply needs --request");
    expect(() => parseCli(["--session", "abc", "--request", "r1", "go"], "/")).toThrow("--request works only with --reply");
    expect(parseCli(["--set-mode", "abc", "auto"], "/").command).toEqual({ kind: "setMode", session: "abc", mode: "auto" });
    expect(parseCli(["--rules"], "/").command).toEqual({ kind: "rules" });
    expect(() => parseCli(["--cwd", "/p", "--mode", "yolo", "t"], "/")).toThrow("--mode must be");
    expect(() => parseCli(["--session", "a", "--mode", "ask", "t"], "/")).toThrow("--mode works only with --cwd");
    // Other text answers the agent's question (CHAT-097): a number picks an option.
    expect(parseCli(["--reply", "abc", "--request", "r", "maybe"], "/").command).toEqual({ kind: "answer", session: "abc", requestId: "r", answer: { text: "maybe" } });
    expect(parseCli(["--reply", "abc", "--request", "r", "2"], "/").command).toEqual({ kind: "answer", session: "abc", requestId: "r", answer: { option: 2 }, words: "2" });
    expect(() => parseCli(["--set-mode", "abc"], "/")).toThrow("--set-mode needs");
    expect(() => parseCli(["--list", "--answer", "once"], "/")).toThrow("--answer works only");
    expect(() => parseCli(["--rules", "--list"], "/")).toThrow("exactly one");
    // Compaction (M6).
    expect(parseCli(["--compact", " abc "], "/").command).toEqual({ kind: "compact", session: "abc" });
    expect(() => parseCli(["--compact", "abc", "text"], "/")).toThrow("--compact takes no text");
    expect(() => parseCli(["--compact", "abc", "--model", "m"], "/")).toThrow("--compact takes only");
    expect(() => parseCli(["--compact", "abc", "--list"], "/")).toThrow("exactly one");
    // MCP login (MCP-049).
    expect(parseCli(["--mcp-login", "linear"], "/").command).toEqual({ kind: "mcpLogin", name: "linear" });
    expect(parseCli(["--mcp-logout", "p", "--project", "repo"], "/base").command).toEqual({ kind: "mcpLogout", name: "p", project: "/base/repo" });
    expect(() => parseCli(["--mcp-login", "a", "--list"], "/")).toThrow("exactly one");
    expect(() => parseCli(["--mcp-login", " "], "/")).toThrow("a server name is missing");
    expect(() => parseCli(["--mcp-login", "a", "text"], "/")).toThrow("take no text");
    expect(() => parseCli(["--mcp-login", "a", "--model", "m"], "/")).toThrow("take only --project");
    expect(() => parseCli(["--list", "--project", "x"], "/")).toThrow("--project works only with");
  });

  test("--session, --list and --help", () => {
    expect(parseCli(["--session", "abc", "go on"], "/").command).toEqual({ kind: "prompt", session: "abc", text: "go on" });
    expect(parseCli(["--list"], "/").command).toEqual({ kind: "list" });
    expect(parseCli(["--resume", "abc"], "/").command).toEqual({ kind: "resume", session: "abc" });
    expect(parseCli(["--resume", "abc", "--wait-tasks"], "/").command).toEqual({ kind: "resume", session: "abc", waitTasks: true });
    expect(parseCli(["--session", "abc", "--wait-tasks", "go"], "/").command).toEqual({ kind: "prompt", session: "abc", text: "go", waitTasks: true });
    expect(parseCli(["--cwd", "/p", "--wait-tasks", "t"], "/").command).toEqual({ kind: "create", cwd: "/p", task: "t", model: undefined, waitTasks: true });
    expect(parseCli(["-h"], "/").command).toEqual({ kind: "help" });
  });

  test("rejects missing text, mixed modes and unknown options", () => {
    expect(() => parseCli(["--cwd", "x"], "/")).toThrow("task text");
    expect(() => parseCli(["--cwd", "x", "--session", "y", "t"], "/")).toThrow("exactly one");
    expect(() => parseCli([], "/")).toThrow("a task is missing");
    expect(() => parseCli(["--list", "extra"], "/")).toThrow("no text");
    expect(() => parseCli(["--session", "s", "--in-place", "t"], "/")).toThrow("--in-place works only with --cwd");
    expect(() => parseCli(["--list", "--in-place"], "/")).toThrow("--in-place works only with --cwd");
    expect(() => parseCli(["--resume", "s", "more"], "/")).toThrow("--resume takes no text");
    expect(() => parseCli(["--resume", " "], "/")).toThrow("--resume needs a session id");
    expect(() => parseCli(["--resume", "s", "--session", "t", "x"], "/")).toThrow("exactly one");
    expect(() => parseCli(["--list", "--wait-tasks"], "/")).toThrow("--wait-tasks does not work with --list");
    expect(() => parseCli(["--bogus"], "/")).toThrow();
    expect(() => parseCli(["--list", "--url", "not-a-url"], "/")).toThrow("ws:// address");
  });

  test("CLI-251: a text without a mode flag is --cwd <base dir>, with every flag of a new session", () => {
    const same = (args: string[]) => expect(parseCli(args, "/home/u")).toEqual(parseCli(["--cwd", "/home/u", ...args], "/elsewhere"));
    same(["what is this project"]);
    same(["fix", "it"]);
    same(["--in-place", "--model", "m", "--connection", "lm", "--mode", "auto", "--role", "reviewer", "--wait-tasks", "--answer", "once", "--timeout", "5", "--json", "fix it"]);
    same(["--json-stream", "fix it"]);
    expect(parseCli(["fix it"], "/home/u").command).toEqual({ kind: "create", cwd: "/home/u", task: "fix it", model: undefined });
  });

  test("CLI-251: one word or a misplaced command starts nothing; --cwd takes one word as before", () => {
    for (const args of [["reveiw"], [" reveiw "], ["--in-place", "reveiw"], ["--", "reveiw"]]) expect(() => parseCli(args, "/")).toThrow('no command "reveiw"; a task needs more than one word, or pass --cwd');
    for (const args of [["--json", "review", "HEAD"], ["--json", "", "review", "HEAD"], ["--json", "review"], ["help", "agents", "--json"]]) expect(() => parseCli(args, "/")).toThrow("is a command");
    expect(parseCli(["--json", "--", "review", "HEAD"], "/p")).toEqual(parseCli(["--cwd", "/p", "--json", "--", "review", "HEAD"], "/"));
    expect(parseCli(["review the last commit"], "/p").command).toMatchObject({ kind: "create", task: "review the last commit" });
    expect(parseCli(["--cwd", "/p", "fix"], "/").command).toMatchObject({ kind: "create", cwd: "/p", task: "fix" });
    expect(() => parseCli(["--request", "r", "two words"], "/")).toThrow("--request works only with --reply");
    expect(() => parseCli(["   "], "/")).toThrow("a task is missing");
  });

  test("formatError prints the code, params and detail without localization", () => {
    expect(formatError({ code: "llm_unreachable", params: { url: "http://x" }, detail: "ECONNREFUSED" })).toBe(
      'error: llm_unreachable {"url":"http://x"}\n  detail: ECONNREFUSED',
    );
    expect(formatError({ code: "no_model" })).toBe("error: no_model");
  });
});

test("escapeControl keeps newlines and tabs, shows other control characters", () => {
  expect(escapeControl("a\tb\nc\x1b]0;title\x07\r\x9b")).toBe("a\tb\nc\\x1b]0;title\\x07\\x0d\\x9b");
});

describe("resolveConnection", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "agent-home-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const file = () => join(home, "daemon.json");
  const live = () => writeDaemonInfo(file(), { port: 4321, pid: process.pid, token: "file-token", startedAt: 1 });
  const fails = async (env: Record<string, string>, url?: string) => {
    try {
      await resolveConnection(url, { GREMLIN_HOME: home, ...env });
    } catch (e) {
      if (e instanceof CliError) return { code: e.code, params: e.params };
      throw e;
    }
    throw new Error("resolved");
  };

  test("reads the port and token from daemon.json", async () => {
    await live();
    expect(await resolveConnection(undefined, { GREMLIN_HOME: home })).toEqual({ url: "ws://127.0.0.1:4321", token: "file-token" });
  });

  test("--url and GREMLIN_TOKEN override the file", async () => {
    await live();
    expect(await resolveConnection("ws://127.0.0.1:4321/", { GREMLIN_HOME: home })).toEqual({
      url: "ws://127.0.0.1:4321/",
      token: "file-token",
    });
    expect(await resolveConnection("ws://h:1", { GREMLIN_HOME: home, GREMLIN_TOKEN: "env" })).toEqual({ url: "ws://h:1", token: "env" });
    expect(await resolveConnection(undefined, { GREMLIN_HOME: home, GREMLIN_TOKEN: "env" })).toEqual({
      url: "ws://127.0.0.1:4321",
      token: "env",
    });
    // Both given: the file is not needed at all.
    await rm(file());
    expect(await resolveConnection("ws://h:1", { GREMLIN_HOME: home, GREMLIN_TOKEN: "env" })).toEqual({ url: "ws://h:1", token: "env" });
  });

  test("the file's token is not sent to another address", async () => {
    await live();
    for (const url of ["ws://h:4321", "ws://127.0.0.1:4322", "wss://127.0.0.1:4321", "ws://127.0.0.1:4321/x", "ws://u:p@127.0.0.1:4321", "ws://localhost:4321", "ws://[::1]:4321"]) {
      expect(await fails({}, url)).toEqual({ code: "token_required", params: { url } });
    }
  });

  test("a daemon on the default ws port matches a url without a port", async () => {
    await writeDaemonInfo(file(), { port: 80, pid: process.pid, token: "file-token", startedAt: 1 });
    expect(await resolveConnection("ws://127.0.0.1", { GREMLIN_HOME: home })).toEqual({ url: "ws://127.0.0.1", token: "file-token" });
  });

  test("no file, a stale file or a broken one is a coded error", async () => {
    expect(await fails({})).toEqual({ code: "daemon_not_running", params: { file: file() } });
    // GREMLIN_TOKEN alone still needs the port from the file.
    expect(await fails({ GREMLIN_TOKEN: "env" })).toEqual({ code: "daemon_not_running", params: { file: file() } });

    // A pid that cannot exist: the daemon that wrote the file is gone.
    await writeDaemonInfo(file(), { port: 4321, pid: 2 ** 22 + 1, token: "t", startedAt: 1 });
    expect(await fails({})).toEqual({ code: "daemon_info_stale", params: { file: file(), pid: 2 ** 22 + 1 } });

    await writeFile(file(), "{not json");
    expect(await fails({})).toEqual({ code: "daemon_info_invalid", params: { file: file() } });
    await writeFile(file(), JSON.stringify({ port: 4321, pid: process.pid }));
    expect(await fails({})).toEqual({ code: "daemon_info_invalid", params: { file: file() } });
  });

  test("CLI errors print like daemon errors", () => {
    expect(formatError(new CliError("daemon_info_stale", { file: "/h/daemon.json", pid: 7 }))).toBe(
      'error: daemon_info_stale {"file":"/h/daemon.json","pid":7}',
    );
  });
});

describe("renderPrompt", () => {
  test("fills cwd and platform, leaves unknown placeholders", () => {
    expect(renderPrompt("in {{cwd}} on {{platform}} {{branch}} {{constructor}}", { cwd: "/p", platform: "darwin" })).toBe(
      "in /p on darwin {{branch}} {{constructor}}",
    );
  });

  test("the shipped system prompt is short and fully rendered", () => {
    // As the daemon starts a session (TOOL-173): the core and the list of tool groups, no group's rules.
    const groups = TOOL_GROUPS.map((g) => ({ name: g.name, line: g.line }));
    const text = systemPromptBuilder()({ cwd: "/work/$&repo", groups, groupDocs: [] });
    expect(text).toContain("Working folder: /work/$&repo");
    expect(text).not.toMatch(/\{\{\w+\}\}/);
    for (const tool of ["read", "write", "edit", "bash", "tools_enable"]) expect(text).toContain(`\`${tool}\``);
    // SPEC 6.2: up to ~1000 tokens; ~4 characters per token for English. The groups' rules come with `tools_enable`.
    expect(text.length).toBeLessThan(3800);
    // Every group's rules at once (a daemon without groups on demand) were 4800 before TOOL-173.
    expect(systemPromptBuilder()({ cwd: "/work/$&repo" }).length).toBeLessThan(4900);
  });
});

describe("runCli against the daemon", () => {
  let dir: string;
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;
  let output: string;
  const out = (s: string) => void (output += s);

  beforeEach(async () => {
    // Real path: the CLI resolves symlinks (/var -> /private/var on macOS).
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-")));
    llm = createFakeLlm();
    manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      toolsFactory: createTools,
    });
    server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 4096 }] }),
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
    output = "";
  });

  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await rm(dir, { recursive: true, force: true });
  });

  test("create streams the reply and tool calls, then continue and list work", async () => {
    llm.reply(
      { thinking: ["plan"], text: ["Writing."], toolCalls: [{ name: "write", args: { path: "a.txt", content: "x\n" } }] },
      { text: ["Done: ", "a.txt created.\x1b[2J"] },
    );
    const code = await runCli({ kind: "create", cwd: dir, task: "make a.txt", inPlace: true }, { url: server.url, token: TEST_TOKEN, out });
    expect(code).toBe(0);
    const id = manager.list()[0]!.id;
    expect(output).toBe(
      [
        `session ${id}`,
        "[thinking] plan",
        "Writing.",
        '> write {"path":"a.txt","content":"x\\n"}',
        "< ok (write)",
        "    Wrote 2 bytes to a.txt",
        "Done: a.txt created.\\x1b[2J",
        "[done]",
        `continue: --session ${id} "<text>"`,
        "",
      ].join("\n"),
    );

    output = "";
    llm.reply({ text: ["Again."] });
    expect(await runCli({ kind: "prompt", session: id, text: "more" }, { url: server.url, token: TEST_TOKEN, out })).toBe(0);
    expect(output).toBe("Again.\n[done]\n");

    output = "";
    expect(await runCli({ kind: "list" }, { url: server.url, token: TEST_TOKEN, out })).toBe(0);
    expect(output).toContain(`${id}  done`);
    expect(output).toContain(`cwd: ${dir}  model: fake-model`);
  });

  test("a follow-up to a busy session waits for its own reply, not the current run's end", async () => {
    const gate = deferred();
    llm.reply({ text: ["first reply"], gate: gate.promise }, { text: ["second reply"] });
    const first = runCli({ kind: "create", cwd: dir, task: "first", inPlace: true }, { url: server.url, token: TEST_TOKEN, out: () => {} });
    await llm.waitForCall(1);
    const id = manager.list()[0]!.id;

    const second = runCli({ kind: "prompt", session: id, text: "second" }, { url: server.url, token: TEST_TOKEN, out });
    // Give the second CLI time to connect and send its prompt while the first run still waits.
    await Bun.sleep(50);
    expect(manager.get(id)?.status).toBe("running");
    gate.resolve();
    expect(await second).toBe(0);
    expect(await first).toBe(0);
    expect(output).toBe("second reply\n[done]\n");
  });

  test("--cwd through a symlink and `..` names the folder the filesystem sees", async () => {
    // dir/link -> dir/real/inner, so link/.. is dir/real (path.resolve would say dir).
    await mkdir(join(dir, "real", "inner"), { recursive: true });
    await symlink(join(dir, "real", "inner"), join(dir, "link"));
    llm.reply({ text: ["ok"] });
    const { command } = parseCli(["--cwd", "link/..", "--in-place", "t"], dir);
    expect(await runCli(command as Exclude<typeof command, { kind: "help" | "version" }>, { url: server.url, token: TEST_TOKEN, out })).toBe(0);
    expect(manager.list()[0]!.cwd).toBe(join(dir, "real"));
  });

  test("an LLM failure ends with the error code and exit 1", async () => {
    llm.reply({ error: "model crashed" });
    const code = await runCli({ kind: "create", cwd: dir, task: "t", inPlace: true }, { url: server.url, token: TEST_TOKEN, out });
    expect(code).toBe(1);
    // Printed once: the reply's error and the session status carry the same one.
    expect(output).toBe(
      `session ${manager.list()[0]!.id}\nerror: llm_error\n  detail: model crashed\n[error] t\n` +
        `continue: --session ${manager.list()[0]!.id} "<text>"\n`,
    );
  });

  test("an unknown session and a missing folder fail without a run", async () => {
    let errors = "";
    const err = (s: string) => void (errors += s);
    expect(await runCli({ kind: "prompt", session: "nope", text: "x" }, { url: server.url, token: TEST_TOKEN, out, err })).toBe(1);
    expect(errors).toBe('error: unknown_session {"id":"nope"}\n');
    expect(await runCli({ kind: "create", cwd: join(dir, "missing"), task: "x" }, { url: server.url, token: TEST_TOKEN, out, err })).toBe(2);
    expect(errors).toContain("--cwd is not a folder");
    // `file/..` is ENOTDIR for the filesystem, not the file's folder.
    await writeFile(join(dir, "package.json"), "{}");
    errors = "";
    expect(await runCli({ kind: "create", cwd: `${dir}/package.json/..`, task: "x" }, { url: server.url, token: TEST_TOKEN, out, err })).toBe(2);
    expect(errors).toContain("--cwd is not a folder");
    expect(llm.calls).toHaveLength(0);
  });

  test("POLISH-073: --mode reaches a current daemon, with no version warning", async () => {
    llm.reply({ text: ["Ok."] });
    let errors = "";
    const code = await runCli({ kind: "create", cwd: dir, task: "t", inPlace: true, permissionMode: "ask" }, { url: server.url, token: TEST_TOKEN, out, err: (s) => void (errors += s) });
    expect(code).toBe(0);
    expect(manager.list()[0]!.permissionMode).toBe("ask");
    expect(errors).toBe("");
  });

  test("no daemon: a clear message and exit 2", async () => {
    let errors = "";
    const code = await runCli({ kind: "list" }, { url: "ws://127.0.0.1:1", token: TEST_TOKEN, out, err: (s) => void (errors += s) });
    expect(code).toBe(2);
    expect(errors).toContain("cannot connect to the daemon at ws://127.0.0.1:1");
  });
});

describe("MCP-054: MCP rules in the CLI", () => {
  test("«Всегда» and the saved rule name the server's tool, not edits", () => {
    const rule = { kind: "mcpTool" as const, scope: "global" as const, server: "github", tool: "create_issue" };
    const req = formatPermissionRequest({ id: "r", toolCallId: "c", tool: "mcp__github__create_issue", args: {}, dangerous: false, reasons: [], alwaysRules: [rule], project: "/p", at: 0 });
    expect(req).toContain("always adds: MCP tool create_issue of global server github");
    const rules = formatRules({ defaultMode: "ask", auto: { allow: [], deny: [] }, projects: [{ project: "/p", rules: [{ ...rule, id: "r1", createdAt: 0 }] }] });
    expect(rules).toContain("r1  MCP tool create_issue of global server github");
    expect(rules).not.toContain("edits");
  });
});

describe("TALK-123: --reply with digits to a question without options", () => {
  let fake: ReturnType<typeof Bun.serve>;
  let replies: { answer: unknown }[];
  beforeEach(() => {
    replies = [];
    const request = { id: "r1", toolCallId: "c1", question: "Which port?", options: [], at: 0, to: "parent" };
    const session = {
      id: "s1",
      parentId: "p1",
      title: "t",
      repoRoot: "/p",
      cwd: "/p",
      branch: null,
      isolation: "inPlace",
      model: { modelId: "m" },
      permissionMode: "bypass",
      status: "waiting",
      recap: "",
      createdAt: 0,
      updatedAt: 0,
      questionRequest: request,
    };
    // Answers like the daemon: a number to a question without options is taken as words (`questionReply`).
    fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { t: string; answer?: { option?: number; text?: string } };
          if (msg.t === "hello") {
            ws.send(JSON.stringify({ t: "init", protocolVersion: PROTOCOL_VERSION, sessions: [session], models: [], defaultModel: null, llmUrl: "http://llm.test/v1", llmOnline: true, connections: [], permissionRules: { rules: [] } }));
          }
          if (msg.t === "questionReply") {
            replies.push({ answer: msg.answer });
            const text = msg.answer?.text ?? String(msg.answer?.option);
            ws.send(JSON.stringify({ t: "questionResolved", id: "s1", requestId: "r1", outcome: "answered", answer: { text }, by: "user" }));
          }
        },
      },
    });
  });
  afterEach(() => void fake.stop(true));

  test("the digits go as typed text and the CLI ends once its answer is taken", async () => {
    const { command } = parseCli(["--reply", "s1", "--request", "r1", "0080"], "/");
    let output = "";
    const run = runCli(command as Exclude<typeof command, { kind: "help" | "version" }>, { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (x) => void (output += x), err: () => {} });
    const code = await Promise.race([run, Bun.sleep(2000).then(() => "hangs")]);
    expect(code).toBe(0);
    expect(replies).toEqual([{ answer: { text: "0080" } }]);
    expect(output).toContain("[question answered]");
  });
});

describe("POLISH-073: the CLI against an older daemon", () => {
  /** What a daemon from before M4 sends: no `protocolVersion`, no connections, no permission rules. */
  const OLD_INIT = { t: "init", sessions: [] as object[], models: [], defaultModel: null, llmUrl: "http://llm.test/v1", llmOnline: true };
  const session = (id: string, status: string): object => ({
    id,
    parentId: null,
    title: "t",
    repoRoot: "/p",
    cwd: "/p",
    branch: null,
    isolation: "inPlace",
    model: { modelId: "old-model" },
    permissionMode: "bypass",
    status,
    recap: "",
    createdAt: 0,
    updatedAt: 0,
  });

  let dir: string;
  let fake: ReturnType<typeof Bun.serve>;
  let received: { t: string; [k: string]: unknown }[];
  let init: Record<string, unknown>;
  let output: string;
  let errors: string;
  const io = { out: (s: string) => void (output += s), err: (s: string) => void (errors += s) };
  const url = (): string => `ws://127.0.0.1:${fake.port}`;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-old-")));
    received = [];
    init = { ...OLD_INIT, sessions: [session("s1", "done")] };
    output = "";
    errors = "";
    // An old daemon, faked: `init` after `hello`, and a `create` runs to `done` at once (it ignores what it
    // does not know, as the real one did).
    fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { t: string; reqId?: string; prompt?: string };
          received.push(msg);
          if (msg.t === "hello") ws.send(JSON.stringify(init));
          if (msg.t === "create") {
            ws.send(JSON.stringify({ t: "created", reqId: msg.reqId, id: "s2" }));
            ws.send(JSON.stringify({ t: "message", id: "s2", message: { role: "user", text: msg.prompt } }));
            ws.send(JSON.stringify({ t: "session", session: session("s2", "done") }));
          }
        },
      },
    });
  });

  afterEach(async () => {
    fake.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  const WARNING = `gremlin: warning: the daemon is older than this CLI (no protocol version, the CLI has ${PROTOCOL_VERSION}); restart it from this checkout to get every feature\n`;

  test("--mode is refused: nothing is sent, the reason goes to stderr, exit 1", async () => {
    const code = await runCli({ kind: "create", cwd: dir, task: "t", permissionMode: "ask" }, { url: url(), token: TEST_TOKEN, ...io });
    expect(code).toBe(1);
    expect(received.map((m) => m.t)).toEqual(["hello"]);
    expect(output).toBe("");
    expect(errors).toBe(`${WARNING}gremlin: this daemon is too old for --mode (it would ignore it); nothing was sent. Update and restart the daemon.\n`);
  });

  test("--mode and --connection together name both flags", async () => {
    const code = await runCli({ kind: "create", cwd: dir, task: "t", permissionMode: "auto", connectionId: "lm" }, { url: url(), token: TEST_TOKEN, ...io });
    expect(code).toBe(1);
    expect(received.map((m) => m.t)).toEqual(["hello"]);
    expect(errors).toContain("gremlin: this daemon is too old for --connection, --mode (it would ignore them)");
  });

  test("an M4 daemon without permission rules still refuses --mode, but takes --connection", async () => {
    init = { ...init, connections: [], defaultConnectionId: "local" };
    expect(await runCli({ kind: "create", cwd: dir, task: "t", permissionMode: "ask" }, { url: url(), token: TEST_TOKEN, ...io })).toBe(1);
    expect(errors).toContain("too old for --mode");
    errors = "";
    expect(await runCli({ kind: "create", cwd: dir, task: "t", connectionId: "lm" }, { url: url(), token: TEST_TOKEN, ...io })).toBe(0);
    expect(received.find((m) => m.t === "create")).toMatchObject({ connectionId: "lm" });
    expect(errors).toBe(WARNING);
  });

  test("without --mode the CLI works as before, with one version warning", async () => {
    const code = await runCli({ kind: "create", cwd: dir, task: "hi" }, { url: url(), token: TEST_TOKEN, ...io });
    expect(code).toBe(0);
    const create = received.find((m) => m.t === "create")!;
    expect(create).toMatchObject({ cwd: dir, prompt: "hi" });
    expect("permissionMode" in create).toBe(false);
    expect(output).toBe('session s2\n[done]\ncontinue: --session s2 "<text>"\n');
    expect(errors).toBe(WARNING);

    output = "";
    errors = "";
    expect(await runCli({ kind: "list" }, { url: url(), token: TEST_TOKEN, ...io })).toBe(0);
    expect(output).toContain("s1  done");
    expect(errors).toBe(WARNING);
  });

  test("--set-mode is refused too, before anything is sent", async () => {
    const code = await runCli({ kind: "setMode", session: "s1", mode: "ask" }, { url: url(), token: TEST_TOKEN, ...io });
    expect(code).toBe(1);
    expect(received.map((m) => m.t)).toEqual(["hello"]);
    expect(errors).toBe(`${WARNING}gremlin: this daemon is too old for --set-mode (it would ignore it); nothing was sent. Update and restart the daemon.\n`);
  });

  test("a newer daemon gets the other warning, and the command still runs", async () => {
    init = { ...init, protocolVersion: 99, connections: [], defaultConnectionId: "local", permissionRules: { defaultMode: "ask", auto: { allow: [], deny: [] }, projects: [] } };
    expect(await runCli({ kind: "create", cwd: dir, task: "t", permissionMode: "ask" }, { url: url(), token: TEST_TOKEN, ...io })).toBe(0);
    expect(received.find((m) => m.t === "create")).toMatchObject({ permissionMode: "ask" });
    expect(errors).toBe(`gremlin: warning: the daemon is newer than this CLI (protocol 99, the CLI has ${PROTOCOL_VERSION}); update this checkout\n`);
  });
});

describe("REL-220: subagents in the CLI", () => {
  test("a subagent's permission request names it; a dangerous one too", () => {
    const base = { id: "r", toolCallId: "c", tool: "bash", args: { command: "rm -rf build" }, reasons: [], project: "/p", at: 0 };
    expect(formatPermissionRequest({ ...base, dangerous: false, subagent: { id: "x", name: "Шмыг" } })).toStartWith('[permission of subagent "Шмыг"] bash: rm -rf build');
    expect(formatPermissionRequest({ ...base, dangerous: true, subagent: { id: "x", name: "Шмыг" } })).toStartWith('[permission, dangerous of subagent "Шмыг"] bash: rm -rf build');
    expect(formatPermissionRequest({ ...base, dangerous: false })).toStartWith("[permission] bash: rm -rf build");
  });

  test("--wait-tasks prints a subagent's report as a subagent's and exits when the last subagent is interrupted", async () => {
    const meta = (status: string, subagents: object[]) => ({
      id: "s1",
      parentId: null,
      title: "t",
      repoRoot: "/p",
      cwd: "/p",
      branch: null,
      isolation: "in-place",
      model: { connectionId: "lm", modelId: "m" },
      permissionMode: "bypass",
      status,
      recap: "",
      createdAt: 0,
      updatedAt: 0,
      subagents,
    });
    const a = (status: string) => ({ id: "a", name: "Шмыг", status, startedAt: 1 });
    const b = (status: string) => ({ id: "b", name: "Пыхтелка", status, startedAt: 2 });
    const report = { kind: "taskReport", taskId: "a", title: "Шмыг", status: "done", branch: null, recap: "all good", subagent: true };
    let socket: { send(x: string): void } | undefined;
    const send = (x: object) => socket!.send(JSON.stringify(x));
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, raw) {
          socket = ws;
          const msg = JSON.parse(String(raw)) as { t: string; text?: string };
          if (msg.t === "hello") send({ t: "init", protocolVersion: PROTOCOL_VERSION, sessions: [meta("done", [])], models: [], defaultModel: null, llmUrl: "http://llm.test/v1", llmOnline: true, connections: [], permissionRules: { rules: [] } });
          if (msg.t === "prompt") {
            send({ t: "message", id: "s1", message: { role: "user", text: msg.text } });
            send({ t: "session", session: meta("running", [a("running"), b("running")]) });
            send({ t: "session", session: meta("done", [a("done"), b("running")]) });
            send({ t: "message", id: "s1", message: { role: "user", text: "report", origin: report, source: { kind: "chip", sessionId: "a", title: "Шмыг", subagent: true } } });
            send({ t: "session", session: meta("running", [a("done"), b("running")]) });
            send({ t: "session", session: meta("done", [a("done"), b("running")]) });
            // Another client stops the last subagent: no report comes, the session stays `done`.
            send({ t: "session", session: meta("done", [a("done"), b("interrupted")]) });
          }
        },
      },
    });
    try {
      let output = "";
      const run = runCli({ kind: "prompt", session: "s1", text: "go", waitTasks: true }, { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (x) => void (output += x), err: () => {} });
      const code = await Promise.race([run, Bun.sleep(2000).then(() => "hangs")]);
      expect(code).toBe(0);
      expect(output).toContain('[report] subagent "Шмыг" done: all good');
      expect(output).not.toContain("[report] task");
      expect(output).toContain('[subagent "Пыхтелка" interrupted]');
    } finally {
      fake.stop(true);
    }
  });
});

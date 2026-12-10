// A chat's file tools (POLISH-222): `read`, `write`, `edit`, `bash` with full paths only, `bash` in the home folder;
// `read` runs, every change and command asks in Запрос and Авто (only Bypass runs them), «Всегда» is a rule of the chat,
// protected places and `.git` internals are dangerous, denylist commands too; still no chip tools.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localModel } from "./models.ts";
import { chatProtectedPaths, decide } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, PermissionMode, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";
import { createScriptTool } from "./tools/script.ts";

let root: string;
let home: string;
let data: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chat-files-")));
  home = join(root, "user");
  data = join(root, "gremlin");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_ed25519"), "secret\n");
  await writeFile(join(home, "notes.txt"), "one\ntwo\n");
  await mkdir(join(data, "worktrees"), { recursive: true });
  await writeFile(join(data, "worktrees", "keys.json"), "{}\n");
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 131072, "http://llm.test/v1"),
    toolsFactory: createTools,
    systemPrompt: systemPromptBuilder(),
    home,
    worktreesDir: join(data, "worktrees"),
    scratchDir: join(data, "scratch"),
    designsDir: join(data, "designs"),
    imagesDir: join(data, "images"),
    maxConcurrent: 10,
    ...opts,
  });
  managers.push(manager);
  return { manager, llm };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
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

/** The session's next permission card, or the end of its turn (null). */
const nextStop = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    if (s?.status === "waiting" && s.permissionRequest) return { request: s.permissionRequest };
    return s && FINAL.includes(s.status) ? { request: null } : undefined;
  }, `session ${id} waits or settles`);

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}

async function chat(m: SessionManager, llm: FakeLlm, mode: PermissionMode, calls: { name: string; args: Record<string, unknown> }[][]) {
  llm.reply(...calls.map((toolCalls) => ({ toolCalls })), { text: ["Done."] });
  return m.create({ cwd: "", chat: true, prompt: "do it", model: "m", permissionMode: mode });
}

describe("chat file tools", () => {
  test("a chat has read, write, edit and bash with full paths; still no chip or subagent tools", async () => {
    const { manager, llm } = setup();
    llm.reply({ text: ["Hi."] });
    const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    await settled(manager, s.id);
    const tools = llm.calls[0]!.tools!;
    const names = tools.map((t) => t.name);
    for (const name of ["read", "write", "edit", "bash"]) expect(names).toContain(name);
    for (const name of ["start_task", "message_task", "list_tasks", "propose_chip", "start_subagent", "list_subagents", "dev_server"]) expect(names).not.toContain(name);
    for (const name of ["read", "write", "edit"]) expect(tools.find((t) => t.name === name)!.description).toContain("The path is full: absolute or starting with ~");
    expect(tools.find((t) => t.name === "bash")!.description).toContain("home folder");
    const prompt = llm.calls[0]!.systemPrompt!;
    expect(prompt).toContain(`Home folder: ${home}`);
    expect(prompt).toContain("Paths are full only");
    expect(prompt).toContain("suggest a session in that project");
    expect(prompt).not.toContain("{{");
    // Still no chips and no changes view.
    await expect(manager.startChip(s.id, { quote: "x", text: "y" })).rejects.toMatchObject({ code: "scratch_chip" });
    await expect(manager.changes(s.id)).rejects.toMatchObject({ code: "scratch_changes" });
  });

  test("a relative path is an error the model reads, with no card and nothing written", async () => {
    const { manager, llm } = setup();
    const s = await chat(manager, llm, "ask", [[{ name: "read", args: { path: "notes.txt" } }], [{ name: "write", args: { path: "new.txt", content: "x" } }]]);
    expect((await nextStop(manager, s.id)).request).toBeNull();
    const results = toolResults(manager, s.id);
    expect(results.map((r) => [r.toolName, r.isError])).toEqual([["read", true], ["write", true]]);
    for (const r of results) expect(r.text).toContain("Use a full path");
    expect(existsSync(join(home, "new.txt"))).toBe(false);
  });

  test("read runs without a card in Запрос, by an absolute path and by ~", async () => {
    const { manager, llm } = setup();
    const s = await chat(manager, llm, "ask", [[{ name: "read", args: { path: "~/notes.txt" } }, { name: "read", args: { path: join(home, "notes.txt") } }]]);
    expect((await nextStop(manager, s.id)).request).toBeNull();
    const results = toolResults(manager, s.id);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    for (const r of results) expect(r.text).toContain("two");
  });

  for (const mode of ["auto", "ask"] as const) {
    test(`write, edit and bash ask in ${mode}; «Всегда» is offered`, async () => {
      const { manager, llm } = setup();
      const s = await chat(manager, llm, mode, [
        [{ name: "write", args: { path: "~/new.txt", content: "hi\n" } }],
        [{ name: "edit", args: { path: "~/notes.txt", old: "two", new: "three" } }],
        [{ name: "bash", args: { command: "ls" } }],
      ]);
      const code = mode === "ask" ? "ask_mode" : "chat_change";
      const seen: string[] = [];
      for (;;) {
        const { request } = await nextStop(manager, s.id);
        if (!request) break;
        seen.push(request.tool);
        expect(request.dangerous).toBe(false);
        expect(request.project).toBe(`chat:${s.id}`);
        expect(request.reasons).toContainEqual({ code, params: { tool: request.tool } });
        expect(request.alwaysRules).toEqual(request.tool === "bash" ? [{ kind: "command", prefix: "ls" }] : [{ kind: "edit" }]);
        await manager.permissionReply(s.id, request.id, "once");
      }
      // `ls` is on the Авто allowlist of a project, not of a chat.
      expect(seen).toEqual(["write", "edit", "bash"]);
      expect(toolResults(manager, s.id).map((r) => r.isError)).toEqual([false, false, false]);
      expect(await readFile(join(home, "new.txt"), "utf8")).toBe("hi\n");
      expect(await readFile(join(home, "notes.txt"), "utf8")).toBe("one\nthree\n");
    });
  }

  test("Bypass runs write, edit and bash without a card; bash runs in the home folder", async () => {
    const { manager, llm } = setup();
    const s = await chat(manager, llm, "bypass", [
      [{ name: "write", args: { path: "~/new.txt", content: "hi\n" } }],
      [{ name: "edit", args: { path: "~/new.txt", old: "hi", new: "bye" } }],
      [{ name: "bash", args: { command: "pwd; printf '%s\\n' \"$HOME\"" } }],
    ]);
    expect((await nextStop(manager, s.id)).request).toBeNull();
    const results = toolResults(manager, s.id);
    expect(results.map((r) => r.isError)).toEqual([false, false, false]);
    // The process's HOME is the folder `~` means to the permission check.
    expect(results[2]!.text.trim().split("\n")).toEqual([home, home]);
    expect(await readFile(join(home, "new.txt"), "utf8")).toBe("bye\n");
  });

  test("«Всегда» is a rule of the chat (`chat:<id>`): the next such call runs, other chats still ask", async () => {
    const permissions = new PermissionRules();
    const { manager, llm } = setup({ permissions });
    const s = await chat(manager, llm, "auto", [[{ name: "write", args: { path: "~/a.txt", content: "a" } }], [{ name: "write", args: { path: "~/b.txt", content: "b" } }]]);
    const first = (await nextStop(manager, s.id)).request!;
    await manager.permissionReply(s.id, first.id, "always");
    expect((await nextStop(manager, s.id)).request).toBeNull();
    expect(permissions.projectRules(`chat:${s.id}`)).toMatchObject([{ kind: "edit" }]);
    expect(existsSync(join(home, "b.txt"))).toBe(true);
    // Another chat has no such rule.
    const other = await chat(manager, llm, "auto", [[{ name: "write", args: { path: "~/c.txt", content: "c" } }]]);
    const card = (await nextStop(manager, other.id)).request!;
    expect(card.tool).toBe("write");
    await manager.permissionReply(other.id, card.id, "deny");
    await settled(manager, other.id);
  });

  test("protected places as in a project: credentials and the data folder are dangerous, read too; .git and the denylist", async () => {
    const { manager, llm } = setup();
    await mkdir(join(home, "repo", ".git"), { recursive: true });
    // A link to a protected place counts by where it leads.
    await symlink(join(home, ".ssh"), join(home, "keys"));
    const s = await chat(manager, llm, "auto", [
      [{ name: "read", args: { path: "~/.ssh/id_ed25519" } }],
      [{ name: "read", args: { path: "~/keys/id_ed25519" } }],
      [{ name: "read", args: { path: join(data, "worktrees", "keys.json") } }],
      [{ name: "bash", args: { command: "cat ~/.ssh/id_ed25519" } }],
      [{ name: "write", args: { path: "~/repo/.git/config", content: "x" } }],
      [{ name: "bash", args: { command: "rm -rf ~/repo" } }],
    ]);
    const cards: { tool: string; codes: string[]; always: boolean }[] = [];
    for (;;) {
      const { request } = await nextStop(manager, s.id);
      if (!request) break;
      expect(request.dangerous).toBe(true);
      cards.push({ tool: request.tool, codes: request.reasons.map((r) => r.code), always: request.alwaysRules !== undefined });
      await manager.permissionReply(s.id, request.id, "deny");
    }
    expect(cards.map((c) => [c.tool, c.codes[0], c.always])).toEqual([
      ["read", "sensitive_path", false],
      ["read", "sensitive_path", false],
      ["read", "sensitive_path", false],
      ["bash", "sensitive_path", false],
      ["write", "git_metadata", false],
      ["bash", "denylist", false],
    ]);
    expect(existsSync(join(home, "repo"))).toBe(true);
    const done = manager.get(s.id)!;
    expect(done.error).toBeUndefined();
  });

  test("the app's default and former data folders and its window's data are protected whatever its data folder is", async () => {
    const { manager, llm } = setup();
    const paths = ["~/.code-gremlin/sessions.json", "~/.coding-agent/x", "~/Library/Application Support/Code Gremlin/Cookies"];
    const s = await chat(manager, llm, "auto", paths.map((path) => [{ name: "read", args: { path } }]));
    const cards: string[] = [];
    for (;;) {
      const { request } = await nextStop(manager, s.id);
      if (!request) break;
      expect(request.dangerous).toBe(true);
      cards.push(request.reasons[0]!.code);
      await manager.permissionReply(s.id, request.id, "deny");
    }
    expect(cards).toEqual(["sensitive_path", "sensitive_path", "sensitive_path"]);
  });
});

describe("chat file policy", () => {
  const rules = new PermissionRules();
  const call = (tool: string, args: unknown, mode: PermissionMode = "auto") => ({
    mode,
    tool,
    args,
    cwd: home,
    scope: "/",
    project: "chat:x",
    chat: true,
    protect: [join(home, ".ssh"), data],
  });

  test("a protected place by any spelling: ~, case, a parent's link; a sibling with a like name is not one", async () => {
    expect(await decide(call("read", { path: "~/.SSH/id_ed25519" }), rules)).toMatchObject({ dangerous: true, reasons: [{ code: "sensitive_path" }] });
    expect(await decide(call("read", { path: "~/.ssh-backup/x" }), rules)).toEqual({ allow: true });
    expect(await decide(call("read", { path: `${home}/../user/.ssh/id_ed25519` }), rules)).toMatchObject({ dangerous: true });
    const cd = await decide(call("bash", { command: `cd ${data} && ls` }), rules);
    expect(cd).toMatchObject({ dangerous: true });
    expect(cd.allow ? [] : cd.reasons.map((r) => r.code)).toEqual(["sensitive_path", "chat_change"]);
  });

  test("a command on a folder that holds a protected place is dangerous too (`tar ~`, `/`); a plain folder is not", async () => {
    for (const command of ["tar czf /tmp/x.tgz ~", "rm -r /", `ls ${home}/..`]) {
      const d = await decide(call("bash", { command }), rules);
      expect(d.allow ? [] : d.reasons.map((r) => r.code)).toContain("sensitive_path");
    }
    await mkdir(join(home, "docs"), { recursive: true });
    expect(await decide(call("bash", { command: "ls ~/docs" }), rules)).toMatchObject({ dangerous: false, reasons: [{ code: "chat_change" }] });
  });

  test("Bypass decides nothing; a relative path is left to the tool, which refuses it", async () => {
    expect(await decide(call("write", { path: "~/.ssh/x", content: "" }, "bypass"), rules)).toEqual({ allow: true });
    expect(await decide(call("write", { path: "x.txt", content: "" }), rules)).toEqual({ allow: true });
    // No card after web content or in a read-only role either: the tool refuses the path, the model fixes it.
    const taint = { code: "web_tainted", params: {} } as const;
    expect(await decide({ ...call("write", { path: "x.txt", content: "" }), taint }, rules)).toEqual({ allow: true });
    expect(await decide({ ...call("edit", { path: "x.txt", old: "a", new: "b" }), roleLimit: { role: "reviewer", writes: "none" } } as never, rules)).toEqual({ allow: true });
  });

  test("a command that walks its current folder (the home folder) is dangerous; one given a plain folder or file is not", async () => {
    for (const command of ["rg token", "rg -uu token", "rg -g *.ts token", "rg -t ts -uu token", "rg --glob=x token", "rg --max-depth 3 token", "grep -r token", "grep -rn -e token", "grep -A 3 -r token", "grep --include x -r token", "grep -d recurse token", "grep --directories=recurse token", "ug token", "git grep --no-index token", "git -C /tmp grep --no-index token", "git grep --no-i token", "git grep token", "grep -d rec token", "grep --directories rec token", "grep -dx token", "grep --rec token", "grep --direct=rec token", "fd -e ts", "find -name x", "find", "du -sh", "du -d 1", "tree -L 2", "ls -R", "fd x"]) {
      const d = await decide(call("bash", { command }), rules);
      expect(`${command}: ${d.allow ? "" : d.reasons.map((r) => r.code).join(",")}`).toBe(`${command}: sensitive_path,chat_change`);
    }
    await mkdir(join(home, "docs"), { recursive: true });
    for (const command of ["rg token ~/docs", "rg -g x -uu token ~/docs", "grep -r token ~/docs", "grep -A 3 -r token ~/docs", "grep token ~/notes.txt", "grep -n token", "find ~/docs -name x", "du -sh ~/docs", "ls", "ls -la", "git grep token ~/docs", "grep -d skip token", "grep -dread token"]) {
      const d = await decide(call("bash", { command }), rules);
      expect([command, d.allow ? [] : d.reasons.map((r) => r.code)]).toEqual([command, ["chat_change"]]);
    }
  });

  test("a protected place by the Data volume's name of a folder (macOS firmlink); the volume's root holds them all", async () => {
    for (const command of ["ls /System/Volumes/Data", "tar czf /tmp/x.tgz /System/Volumes/Data/"]) {
      const d = await decide(call("bash", { command }), rules);
      expect(d.allow ? [] : d.reasons.map((r) => r.code)).toContain("sensitive_path");
    }
    expect(await decide(call("read", { path: `/System/Volumes/Data${home}/.ssh/id_ed25519` }), rules)).toMatchObject({ dangerous: true, reasons: [{ code: "sensitive_path" }] });
  });

  test("a file with another hard link is dangerous to read and change, without «Всегда»; a plain file is not", async () => {
    await link(join(home, ".ssh", "id_ed25519"), join(home, "key-copy"));
    for (const tool of ["read", "write", "edit"]) {
      const d = await decide(call(tool, { path: "~/key-copy", content: "", old: "a", new: "b" }), rules);
      expect(d).toEqual({ allow: false, dangerous: true, reasons: [{ code: "hard_link", params: { path: join(home, "key-copy") } }] });
    }
    expect(await decide(call("read", { path: "~/notes.txt" }), rules)).toEqual({ allow: true });
  });

  test("REL-224: «Всегда» only for a command whose files the check sees; an interpreter or git is allowed once", async () => {
    const own = new PermissionRules();
    const codes = (d: Awaited<ReturnType<typeof decide>>) => (d.allow ? [] : d.reasons.map((r) => r.code));
    await mkdir(join(home, "docs"), { recursive: true });
    for (const command of ["node --version", "python3 -c 1", "git status", "make", "awk 1 ~/notes.txt", "sed -n 1p ~/notes.txt", "du --files0-from=x ~/notes.txt", "wc --files0=x", "wc --files-f=x", "grep -r x ~/docs", "grep --recursive x ~/docs", "grep --directories=recurse x ~/docs", "grep -d recurse x ~/docs", "ls -lR ~/docs", "cp ~/notes.txt ~/docs", "diff ~/docs ~/docs", "mv ~/docs /Volumes/x", "grep -e -- -r x ~/docs", "rm -r ~/docs/z", "rg x ~/docs", "find ~/docs", "du -sh ~/docs", "tree ~/docs"]) {
      const d = await decide(call("bash", { command }), own);
      expect([command, codes(d).join(), d.allow ? undefined : d.alwaysRules]).toEqual([command, "chat_change", undefined]);
    }
    await mkdir(join(home, "docs"), { recursive: true });
    expect(await decide(call("bash", { command: "ls ~/docs" }), own)).toMatchObject({ alwaysRules: [{ kind: "command", prefix: "ls" }] });
    // A rule saved before (or by hand) does not let an interpreter through either; one for `cat` covers `cat`.
    await own.addProjectRules("chat:x", [{ kind: "command", prefix: "node" }, { kind: "command", prefix: "cat" }]);
    expect(codes(await decide(call("bash", { command: "node -e 1" }), own))).toEqual(["chat_change"]);
    expect(await decide(call("bash", { command: "cat ~/notes.txt" }), own)).toEqual({ allow: true });
    // grep adds GREP_OPTIONS, which may walk: no rule for grep then.
    await own.addProjectRules("chat:x", [{ kind: "command", prefix: "grep" }]);
    expect(await decide(call("bash", { command: "grep x ~/notes.txt" }), own)).toEqual({ allow: true });
    const saved = process.env.GREP_OPTIONS;
    process.env.GREP_OPTIONS = "-r";
    try {
      expect(codes(await decide(call("bash", { command: "grep x ~/notes.txt" }), own))).toEqual(["chat_change"]);
    } finally {
      if (saved === undefined) delete process.env.GREP_OPTIONS;
      else process.env.GREP_OPTIONS = saved;
    }
  });

  test("REL-224: a hard-linked file a command names or redirects to is dangerous, before any rule; a plain file is not", async () => {
    const own = new PermissionRules();
    await own.addProjectRules("chat:x", [{ kind: "command", prefix: "cat" }, { kind: "command", prefix: "echo" }]);
    await mkdir(join(home, "docs"), { recursive: true });
    await link(join(home, ".ssh", "id_ed25519"), join(home, "docs", "key-copy"));
    for (const command of ["cat ~/docs/key-copy", `cat ${home}/docs/key-copy`, "echo x > ~/docs/key-copy", "cat < ~/docs/key-copy", "cat ~/docs/key-c*", "cd ~/docs && cat key-copy"]) {
      const d = await decide(call("bash", { command }), own);
      expect([command, d]).toEqual([command, { allow: false, dangerous: true, reasons: [{ code: "hard_link", params: { path: join(home, "docs", "key-copy") } }, { code: "chat_change", params: { tool: "bash" } }] }]);
    }
    expect(await decide(call("bash", { command: "cat ~/notes.txt" }), own)).toEqual({ allow: true });
  });

  test("REL-224: git's credential store under XDG_CONFIG_HOME is protected, by default and where the variable says", async () => {
    const xdg = join(root, "xdg");
    const paths = chatProtectedPaths(home, { XDG_CONFIG_HOME: xdg });
    expect(paths).toContain(join(home, ".git-credentials"));
    expect(paths).toContain(join(home, ".config", "git", "credentials"));
    expect(paths).toContain(join(xdg, "git", "credentials"));
    // A relative XDG_CONFIG_HOME: git takes it from its folder, a chat's commands start in the home folder.
    expect(chatProtectedPaths(home, { XDG_CONFIG_HOME: "rel" })).toContain(`${home}/rel/git/credentials`);
    // Not normalized: `link/..` is where the link's target's parent is, `physicalPath` follows it later.
    expect(chatProtectedPaths(home, { XDG_CONFIG_HOME: "/a/link/../cfg" })).toContain("/a/link/../cfg/git/credentials");
    for (const path of ["~/.config/git/credentials", "~/.git-credentials", join(xdg, "git", "credentials")]) {
      const d = await decide({ ...call("read", { path }), protect: paths }, rules);
      expect([path, d]).toMatchObject([path, { dangerous: true, reasons: [{ code: "sensitive_path" }] }]);
    }
    // The manager's default list has both.
    const { manager, llm } = setup();
    const s = await chat(manager, llm, "auto", [[{ name: "read", args: { path: "~/.config/git/credentials" } }]]);
    const { request } = await nextStop(manager, s.id);
    expect(request?.reasons[0]?.code).toBe("sensitive_path");
    await manager.permissionReply(s.id, request!.id, "deny");
  });

  test("REL-224: an option the check does not know never hides a recursion flag after it; `ls -r` is reverse order, not a walk", async () => {
    for (const command of ["grep --line-buffered -r token", "grep --line-buffered -nr token", "grep -y -r token", "grep --line-buffered --recursive token", "ls --color -R", "ls -lR", "ls -R", "grep --line-buffered --directories=recurse token", "grep --line-buffered --dir recurse token", "grep --line-buffered -d recurse token", "grep -y -drecurse token"]) {
      const d = await decide(call("bash", { command }), rules);
      expect(`${command}: ${d.allow ? "" : d.reasons.map((r) => r.code).join(",")}`).toBe(`${command}: sensitive_path,chat_change`);
    }
    for (const command of ["ls -r", "ls -lrt", "ls -ltr ~/docs", "grep --line-buffered token ~/notes.txt", "grep -e -r", "grep --regexp -r", "grep --line-buffered --directories=skip token"]) {
      await mkdir(join(home, "docs"), { recursive: true });
      const d = await decide(call("bash", { command }), rules);
      expect([command, d.allow ? [] : d.reasons.map((r) => r.code)]).toEqual([command, ["chat_change"]]);
    }
  });

  test("the chat prompt follows the edit mode: no `edit` in the write mode", () => {
    const write = systemPromptBuilder()({ cwd: "", chat: true, codeMode: true, home, editMode: "write" });
    expect(write).toContain("`read`, `write`, `bash`: the user's files");
    expect(write).toContain("`read`, `write` and `bash` stay direct tools");
    expect(write).not.toContain("`edit`");
    const edit = systemPromptBuilder()({ cwd: "", chat: true, codeMode: true, home });
    expect(edit).toContain("`read`, `write`, `edit`, `bash`: the user's files");
    expect(edit).not.toContain("{{");
  });

  test("Code Mode in a chat: the file functions take full paths too", async () => {
    const tool = createScriptTool({ cwd: home, fullPaths: true, tools: createTools({ cwd: home, fullPaths: true }) });
    expect(tool.description).toContain("Paths are full");
    const ok = await tool.execute("s1", { code: 'return await read("~/notes.txt")' });
    expect(JSON.stringify(ok.content)).toContain("one\\ntwo");
    await expect(tool.execute("s2", { code: 'return await read("notes.txt")' })).rejects.toThrow("Use a full path");
    const prompt = systemPromptBuilder()({ cwd: "", chat: true, codeMode: true, home });
    expect(prompt).toContain("with full paths (absolute or starting with `~`)");
    expect(prompt).not.toContain("{{");
  });
});

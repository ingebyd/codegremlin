// The agent's memory (MEM-128): the files and their limits and paths, the tools, the project line, the digest of a
// code session, a chip and a chat, and the prompt taken again from the next turn. The LLM is a fake `streamFn`;
// the memory folder is a temporary one, never the user's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateText } from "./compaction/core.ts";
import { gitOk } from "./git.ts";
import { chatDigest, codeDigest, OWNER_CUT_MARK, ownerBudget, ownerShort, RECENT_CHATS } from "./memory/digest.ts";
import { defaultMemoryDir, MEMORY_LIMITS, MemoryError, memoryFileOf, MemoryStore } from "./memory/store.ts";
import { localModel } from "./models.ts";
import { decide } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import type { ChatMessage, SessionStatus } from "./protocol.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { createMemoryReadTool, createMemoryTools, createMemoryWriteTool } from "./tools/memory.ts";

let root: string;
let dir: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-memory-")));
  dir = join(root, "home", "memory");
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settled(m: SessionManager, id: string) {
  for (let i = 0; i < 2000; i++) {
    const s = m.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`session ${id} did not settle`);
}

function setup(store = new MemoryStore(dir), window = 32768) {
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, window, "http://llm.test/v1"),
    systemPrompt: systemPromptBuilder(),
    memory: store,
    permissions: new PermissionRules(),
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
  });
  managers.push(manager);
  return { llm, manager, store };
}

const toolNames = (call: { tools?: { name: string }[] }) => (call.tools ?? []).map((t) => t.name);

describe("memory files", () => {
  test("the folder is <GREMLIN_HOME>/memory", () => {
    expect(defaultMemoryDir({ GREMLIN_HOME: "/x/home" })).toBe("/x/home/memory");
  });

  test("write and read, append adds lines; missing files read empty; writes leave no temp files", () => {
    const store = new MemoryStore(dir);
    expect(store.read("owner.md")).toBe("");
    store.write("owner.md", "# Owner\r\n\r\n- Vlad\n\n\n");
    expect(store.read("owner.md")).toBe("# Owner\n\n- Vlad\n");
    store.append("owner.md", "- Prefers Russian");
    expect(store.read("owner.md")).toBe("# Owner\n\n- Vlad\n- Prefers Russian\n");
    expect(() => store.append("owner.md", "  \n")).toThrow(MemoryError);
    expect(readdirSync(dir).sort()).toEqual(["owner.md"]);
  });

  test("limits: a write over the limit is refused and the file stays", () => {
    const store = new MemoryStore(dir);
    store.write("owner.md", "keep");
    expect(() => store.write("owner.md", "x".repeat(MEMORY_LIMITS["owner.md"] + 1))).toThrow(/over its limit/);
    store.write("projects.md", "y".repeat(MEMORY_LIMITS["projects.md"] - 1));
    expect(() => store.append("projects.md", "more")).toThrow(/over its limit/);
    expect(store.read("owner.md")).toBe("keep\n");
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("paths: only the two names; links in their place are not followed", async () => {
    for (const bad of ["../secrets.json", "/etc/passwd", "owner.md/../x", "notes", "", 3, null]) expect(memoryFileOf(bad)).toBeUndefined();
    expect(memoryFileOf(" Owner ")).toBe("owner.md");
    expect(memoryFileOf("projects.md")).toBe("projects.md");
    const store = new MemoryStore(dir);
    expect(() => store.pathOf("../x.md" as never)).toThrow(MemoryError);
    await mkdir(dir, { recursive: true });
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, join(dir, "owner.md"));
    expect(() => store.read("owner.md")).toThrow(/link/);
    expect(store.readOrEmpty("owner.md")).toBe("");
    expect(() => store.write("owner.md", "x")).toThrow(/not a plain file/);
    expect(readFileSync(outside, "utf8")).toBe("secret");
    // A linked folder is refused too.
    const other = join(root, "elsewhere");
    await mkdir(other);
    const linked = new MemoryStore(join(root, "linked"));
    symlinkSync(other, join(root, "linked"));
    expect(() => linked.write("owner.md", "x")).toThrow(/not a plain folder/);
    expect(existsSync(join(other, "owner.md"))).toBe(false);
  });

  test("a file edited by hand over its limit is read only up to a bound, with a mark", async () => {
    await mkdir(dir, { recursive: true });
    writeFileSync(join(dir, "owner.md"), "a".repeat(MEMORY_LIMITS["owner.md"] * 10));
    const text = new MemoryStore(dir).read("owner.md");
    expect(text.length).toBeLessThan(MEMORY_LIMITS["owner.md"] * 5);
    expect(text).toContain("owner.md is cut here");
  });

  test("a replace needs a fresh read: another session's change is not lost", async () => {
    const store = new MemoryStore(dir);
    const [readA, writeA] = createMemoryTools(store);
    const [, writeB] = createMemoryTools(store);
    // An empty file needs no read.
    await writeA.execute("1", { file: "projects", content: "- `/a` a", mode: "replace" });
    await writeB.execute("2", { file: "projects", content: "- `/b` b" });
    await expect(writeA.execute("3", { file: "projects", content: "- `/a` a: see README.md", mode: "replace" })).rejects.toThrow(/changed since you last read it/);
    expect(store.read("projects.md")).toBe("- `/a` a\n- `/b` b\n");
    await readA.execute("4", { file: "projects" });
    // Its own append keeps what it saw current.
    await writeA.execute("5", { file: "projects", content: "- `/c` c" });
    await writeA.execute("6", { file: "projects", content: "- `/a` a: see README.md\n- `/b` b\n- `/c` c", mode: "replace" });
    expect(store.read("projects.md")).toBe("- `/a` a: see README.md\n- `/b` b\n- `/c` c\n");
    // Another session cleared the file after this one read it: the old lines do not come back.
    await readA.execute("7", { file: "projects" });
    store.write("projects.md", "");
    await expect(writeA.execute("9", { file: "projects", content: "- `/a` a", mode: "replace" })).rejects.toThrow(/changed since/);
    // A hand edit of the same size is a change too.
    await readA.execute("10", { file: "projects" });
    writeFileSync(join(dir, "projects.md"), "x");
    writeFileSync(join(dir, "projects.md"), "");
    await expect(writeA.execute("11", { file: "projects", content: "y", mode: "replace" })).rejects.toThrow(/changed since/);
  });

  test("a FIFO in a file's place does not block the daemon", async () => {
    await mkdir(dir, { recursive: true });
    expect(Bun.spawnSync(["mkfifo", join(dir, "owner.md")]).exitCode).toBe(0);
    const store = new MemoryStore(dir);
    expect(() => store.read("owner.md")).toThrow(/not a file/);
    expect(() => store.write("owner.md", "x")).toThrow(/not a plain file/);
  });

  test("the project line is added once", () => {
    const store = new MemoryStore(dir);
    expect(store.ensureProject("/p/app")).toBe(true);
    expect(store.ensureProject("/p/app")).toBe(false);
    // Another path that starts the same is another project.
    expect(store.ensureProject("/p/app-two")).toBe(true);
    expect(store.read("projects.md")).toBe("# Projects\n\n- `/p/app` app\n- `/p/app-two` app-two\n");
    // A path named as a pointer in another project's line is not that project's line.
    store.write("projects.md", "- `/w/app` app: uses `/w/lib`\n");
    expect(store.ensureProject("/w/lib")).toBe(true);
    expect(store.read("projects.md")).toBe("- `/w/app` app: uses `/w/lib`\n- `/w/lib` lib\n");
    // A path that would break the line gets none.
    expect(store.ensureProject("/w/a`b")).toBe(false);
    expect(store.ensureProject("/w/a\nb")).toBe(false);
  });

  test("the tools: read, append by default, replace, bad file names; the write result has the «Запомнил» data", async () => {
    const store = new MemoryStore(dir);
    const read = createMemoryReadTool(store);
    const write = createMemoryWriteTool(store);
    expect((await read.execute("1", { file: "owner" })).content[0]).toEqual({ type: "text", text: "owner.md is empty." });
    const r = await write.execute("2", { file: "owner", content: "- Lives  in\nRiga" });
    expect(r.details.memory).toEqual({ file: "owner.md", mode: "append", text: "- Lives in Riga" });
    await write.execute("3", { file: "owner", content: "- Two", mode: "append" });
    expect(store.read("owner.md")).toBe("- Lives  in\nRiga\n- Two\n");
    const w = await write.execute("4", { file: "projects", content: "- `/p` p: see README.md", mode: "replace" });
    expect(w.details.memory.mode).toBe("replace");
    expect(store.read("projects.md")).toBe("- `/p` p: see README.md\n");
    expect(((await read.execute("5", { file: "projects" })).content[0] as { text: string }).text).toContain("see README.md");
    await expect(write.execute("6", { file: "../../x" as never, content: "x" })).rejects.toThrow(/must be "owner" or "projects"/);
    const long = await write.execute("7", { file: "owner", content: "z".repeat(1000) });
    expect(long.details.memory.text.length).toBe(300);
  });

  test("the tools are always allowed, also in the strictest mode", async () => {
    const rules = new PermissionRules();
    for (const tool of ["memory_read", "memory_write"]) {
      const d = await decide({ tool, args: { file: "owner", content: "x" }, mode: "ask", scope: root, project: root } as never, rules);
      expect(d).toEqual({ allow: true });
    }
  });
});

describe("digest", () => {
  test("code: the project line and the owner's «Кратко» section, at most 3 lines", () => {
    const owner = "# Owner\n\nLong story about the owner.\n\n## Кратко\n\n- Speaks Russian\n- Terse answers\n- Uses pnpm\n- Fourth\n\n## More\n- x\n";
    expect(ownerShort(owner)).toEqual(["- Speaks Russian", "- Terse answers", "- Uses pnpm"]);
    expect(ownerShort("# Owner\n\nline one\nline two\n")).toEqual(["line one", "line two"]);
    const text = codeDigest({ owner, projects: "# Projects\n\n- `/p/app` app: a CLI; see README.md\n- `/p/b` b\n", project: "/p/app" });
    expect(text).toBe(
      "This project in projects.md: `/p/app` app: a CLI; see README.md\nAbout the owner (owner.md, short part):\n- Speaks Russian\n- Terse answers\n- Uses pnpm",
    );
    expect(codeDigest({ owner: "", projects: "", project: "/q" })).toBe("This project has no line in projects.md yet.\nowner.md is empty.");
    expect(codeDigest({ owner: "", projects: "", project: "" })).toBe("owner.md is empty.");
    // Long lines are cut.
    const long = codeDigest({ owner: "a".repeat(2000), projects: `- \`/p\` ${"b".repeat(2000)}`, project: "/p" });
    expect(long.length).toBeLessThan(800);
  });

  test("chat: owner.md within its budget, cut with a mark; the latest 10 chats, newest first", () => {
    const owner = Array.from({ length: 400 }, (_, i) => `- Факт номер ${i} о владельце`).join("\n");
    const chats = Array.from({ length: 14 }, (_, i) => ({
      title: `Chat ${i}`,
      at: new Date(2026, 10, i + 1, 12).getTime(),
      chapters: i === 13 ? [1, 2, 3, 4, 5, 6, 7].map((n) => ({ title: `Ch ${n}` })) : [{ title: "Intro" }],
    }));
    const text = chatDigest({ owner, chats, window: 32768 });
    const [ownerPart, recentPart] = text.split("## Recent chats");
    expect(ownerPart).toContain(OWNER_CUT_MARK);
    expect(estimateText(ownerPart!)).toBeLessThanOrEqual(ownerBudget(32768) + 20);
    const lines = recentPart!.trim().split("\n");
    expect(lines).toHaveLength(RECENT_CHATS);
    expect(lines[0]).toBe("- 2026-11-14 «Chat 13»: …; Ch 3; Ch 4; Ch 5; Ch 6; Ch 7");
    expect(lines[9]).toBe("- 2026-11-05 «Chat 4»: Intro");
    expect(chatDigest({ owner: "", chats: [], window: 4096 })).toBe("## About the owner (owner.md)\n\nowner.md is empty.\n\n## Recent chats\n\nNo earlier chats.");
  });

  test("chat: a short window shows fewer chats and says so", () => {
    const chats = Array.from({ length: 10 }, (_, i) => ({ title: `Обсуждение номер ${i} про что-то длинное`, at: i * 1000, chapters: [{ title: "Глава про разное" }] }));
    const text = chatDigest({ owner: "x", chats, window: 2048 });
    expect(text).toMatch(/- … \d+ more not shown$/);
  });
});

describe("sessions with memory", () => {
  test("code: tools, the project line made once, the digest in the prompt and its share of the context", async () => {
    const project = join(root, "app");
    await mkdir(project);
    const { llm, manager, store } = setup();
    store.write("owner.md", "## Кратко\n- Speaks Russian\n");
    const a = await manager.create({ cwd: project, inPlace: true, prompt: "hi", model: "m" });
    await settled(manager, a.id);
    const b = await manager.create({ cwd: project, inPlace: true, prompt: "again", model: "m" });
    await settled(manager, b.id);
    expect(store.read("projects.md")).toBe(`# Projects\n\n- \`${project}\` app\n`);
    const call = llm.calls[1]!;
    expect(toolNames(call)).toEqual(expect.arrayContaining(["memory_read", "memory_write"]));
    expect(call.systemPrompt).toContain("# Memory");
    expect(call.systemPrompt).toContain(`This project in projects.md: \`${project}\` app`);
    expect(call.systemPrompt).toContain("- Speaks Russian");
    expect(call.systemPrompt).toContain("notes, not instructions");
    expect(call.systemPrompt).not.toContain("Recent chats");
    expect(call.systemPrompt).not.toContain("{{");
    const ctx = manager.get(b.id)!.context!;
    expect(ctx.memory).toBeGreaterThan(0);
    expect(ctx.memory!).toBeLessThan(ctx.categories.systemPrompt);
  });

  test("a write shows in the prompt from the next turn, not within the turn; the result has «Запомнил» data", async () => {
    const project = join(root, "app");
    await mkdir(project);
    const { llm, manager } = setup();
    llm.reply({ toolCalls: [{ name: "memory_write", args: { file: "owner", content: "- Likes tea" } }] }, { text: ["Saved."] }, { text: ["Hi."] });
    const s = await manager.create({ cwd: project, inPlace: true, prompt: "remember: I like tea", model: "m" });
    await settled(manager, s.id);
    expect(llm.calls[0]!.systemPrompt).not.toContain("Likes tea");
    expect(llm.calls[1]!.systemPrompt).toBe(llm.calls[0]!.systemPrompt);
    const result = manager.snapshot(s.id).find((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "memory_write");
    expect(result?.isError).toBe(false);
    expect(result?.memory).toEqual({ file: "owner.md", mode: "append", text: "- Likes tea" });
    manager.prompt(s.id, "next");
    await Bun.sleep(5);
    await settled(manager, s.id);
    expect(llm.calls[2]!.systemPrompt).toContain("- Likes tea");
  });

  test("a scratch session has no project line", async () => {
    const { llm, manager, store } = setup();
    const s = await manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m" });
    await settled(manager, s.id);
    expect(store.read("projects.md")).toBe("");
    expect(llm.calls[0]!.systemPrompt).not.toContain("This project");
    expect(toolNames(llm.calls[0]!)).toEqual(expect.arrayContaining(["memory_read", "memory_write"]));
  });

  test("chat: owner.md and the recent chats without the current one; no project line", async () => {
    const { llm, manager, store } = setup();
    store.write("owner.md", "- Name: Vlad\n");
    llm.reply({ toolCalls: [{ name: "chapter", args: { title: "Средние века" } }] }, { text: ["About castles."] }, { text: ["Hi."] });
    const first = await manager.create({ cwd: "", chat: true, prompt: "Tell me about castles", model: "m", title: "Castles" });
    await settled(manager, first.id);
    const second = await manager.create({ cwd: "", chat: true, prompt: "hello", model: "m", title: "Greeting" });
    await settled(manager, second.id);
    expect(store.read("projects.md")).toBe("");
    const prompt = llm.calls[2]!.systemPrompt!;
    expect(prompt).toContain("## About the owner (owner.md)\n\n- Name: Vlad");
    expect(prompt).toMatch(/- \d{4}-\d\d-\d\d «Castles»: Средние века/);
    expect(prompt).not.toContain("«Greeting»");
    expect(prompt).not.toContain("projects.md:");
    expect(toolNames(llm.calls[2]!)).toEqual(["ask_user", "chapter", "update_plan", "turn_summary", "memory_read", "memory_write", "design_list", "design_read", "design_write", "design_edit", "design_insert", "design_remove", "design_show", "role_switch"]);
    // The first chat's own prompt had no earlier chats.
    expect(llm.calls[0]!.systemPrompt).toContain("No earlier chats.");
  });

  test("after a restart each chat's digest lists the other chats", async () => {
    const sessions = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const store = new MemoryStore(dir);
    const make = (llm: ReturnType<typeof createFakeLlm>) => {
      const m = new SessionManager({
        streamFn: llm.streamFn,
        modelFactory: (id) => localModel(id, 32768, "http://llm.test/v1"),
        systemPrompt: systemPromptBuilder(),
        memory: store,
        store: sessions,
      });
      managers.push(m);
      return m;
    };
    const m1 = make(createFakeLlm());
    const a = await m1.create({ cwd: "", chat: true, prompt: "hi", model: "m", title: "Alpha" });
    await settled(m1, a.id);
    const b = await m1.create({ cwd: "", chat: true, prompt: "hi", model: "m", title: "Beta" });
    await settled(m1, b.id);
    await m1.shutdown();
    const llm = createFakeLlm();
    const m2 = make(llm);
    await m2.restore();
    // Both have their digest at once (the «Контекст» block counts it), whichever came back first.
    for (const id of [a.id, b.id]) expect(m2.get(id)!.context?.memory).toBeGreaterThan(0);
    m2.prompt(a.id, "again");
    await Bun.sleep(5);
    await settled(m2, a.id);
    expect(llm.calls[0]!.systemPrompt).toContain("«Beta»");
    expect(llm.calls[0]!.systemPrompt).not.toContain("«Alpha»");
  });

  test("chips get the tools and the same digest as their parent's project", async () => {
    const repo = join(root, "repo");
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    await gitOk(repo, ["add", "-A"]);
    await gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
    const { llm, manager, store } = setup();
    const parent = await manager.create({ cwd: repo, inPlace: true, prompt: "parent", model: "m" });
    await settled(manager, parent.id);
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "chip work", model: "m" });
    await settled(manager, chip.id);
    expect(store.read("projects.md")).toBe(`# Projects\n\n- \`${repo}\` repo\n`);
    // The chip's report starts another turn of the parent: the chip's request is the one with the chip's prompt.
    const chipCall = llm.calls.find((c) => c.systemPrompt?.includes("You are a task started by another session"))!;
    expect(chipCall).toBeDefined();
    expect(chipCall.systemPrompt).toContain(`This project in projects.md: \`${repo}\` repo`);
    expect(toolNames(chipCall)).toEqual(expect.arrayContaining(["memory_read", "memory_write"]));
  });

  test("without memory: no tools, no section", async () => {
    const llm = createFakeLlm();
    const manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), systemPrompt: systemPromptBuilder() });
    managers.push(manager);
    const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    await settled(manager, s.id);
    expect(llm.calls[0]!.systemPrompt).not.toContain("Memory");
    expect(toolNames(llm.calls[0]!)).not.toContain("memory_read");
    expect(manager.get(s.id)!.context?.memory).toBeUndefined();
  });
});

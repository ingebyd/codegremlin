// DES-144: `design_show` opens a drawing in every client's preview. The path rules of `design-path.ts` (inside the
// session's drawings root: the working folder, a chat's `<designs>/<id>`; `..`, an absolute path out, a symlink out,
// a non-HTML or missing file refused), the `designShow` event, the error the model reads, no permission asked, the
// tool in every session, the protocol number.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "./git.ts";
import { DESIGNS_DIR, designRoot, designsDir, resolveDesignPath, strictDesignRoot } from "./design-path.ts";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION, type ChatMessage, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";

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
let cwd: string;
let outside: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-design-")));
  cwd = join(root, "work");
  outside = join(root, "elsewhere");
  await mkdir(join(cwd, "site"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(cwd, "site", "landing.html"), "<h1>hi</h1>");
  await writeFile(join(cwd, "notes.txt"), "text");
  await writeFile(join(outside, "secret.html"), "<p>secret</p>");
  await gitOk(cwd, ["init", "-q", "-b", "main"]);
  await gitOk(cwd, ["add", "-A"]);
  await gitOk(cwd, ["commit", "-q", "-m", "initial"]);
});
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("design-path", () => {
  test("the root: a chat's own folder under designs, any other session its working folder", () => {
    expect(DESIGNS_DIR).toBe("designs");
    expect(designsDir("/h")).toBe("/h/designs");
    expect(designRoot({ id: "s1", cwd: "/p", chat: true }, "/h/designs")).toBe("/h/designs/s1");
    expect(designRoot({ id: "s1", cwd: "/p" }, "/h/designs")).toBe("/p");
    expect(designRoot({ id: "s1", cwd: "/p", chat: false }, "/h/designs")).toBe("/p");
  });

  test("inside is taken, by its real path; out, a symlink out, not HTML, missing are refused", async () => {
    expect(await resolveDesignPath(cwd, "site/landing.html")).toEqual({ ok: true, path: join(cwd, "site", "landing.html") });
    expect(await resolveDesignPath(cwd, join(cwd, "site", "landing.html"))).toEqual({ ok: true, path: join(cwd, "site", "landing.html") });
    expect(await resolveDesignPath(cwd, "../elsewhere/secret.html")).toEqual({ ok: false, code: "outside" });
    expect(await resolveDesignPath(cwd, join(outside, "secret.html"))).toEqual({ ok: false, code: "outside" });
    await symlink(join(outside, "secret.html"), join(cwd, "escape.html"));
    await symlink(outside, join(cwd, "out"));
    expect(await resolveDesignPath(cwd, "escape.html")).toEqual({ ok: false, code: "outside" });
    expect(await resolveDesignPath(cwd, "out/secret.html")).toEqual({ ok: false, code: "outside" });
    expect(await resolveDesignPath(cwd, "notes.txt")).toEqual({ ok: false, code: "not_html" });
    await symlink(join(cwd, "notes.txt"), join(cwd, "notes.html"));
    expect(await resolveDesignPath(cwd, "notes.html")).toEqual({ ok: false, code: "not_html" });
    expect(await resolveDesignPath(cwd, "nope.html")).toEqual({ ok: false, code: "missing" });
    expect(await resolveDesignPath(null, "a.html")).toEqual({ ok: false, code: "session_unknown" });
    expect(await resolveDesignPath(join(root, "gone"), "a.html")).toEqual({ ok: false, code: "session_unknown" });
  });

  test("a `..` part, a folder or a FIFO named .html, a symlinked root of a folder the app made", async () => {
    expect(await resolveDesignPath(cwd, "site/../site/landing.html")).toEqual({ ok: false, code: "outside" });
    await mkdir(join(cwd, "dir.html"));
    expect(await resolveDesignPath(cwd, "dir.html")).toEqual({ ok: false, code: "not_html" });
    Bun.spawnSync(["mkfifo", join(cwd, "pipe.html")]);
    expect(await resolveDesignPath(cwd, "pipe.html")).toEqual({ ok: false, code: "not_html" });
    const alias = join(root, "alias");
    await symlink(cwd, alias);
    expect(await resolveDesignPath(alias, "site/landing.html", { strictRoot: true })).toEqual({ ok: false, code: "session_unknown" });
    expect(await resolveDesignPath(alias, "site/landing.html")).toMatchObject({ ok: true });
    // DES-150: the parent (`designs`) a symlink to another folder: the session folder in it is not trusted either.
    const home = join(root, "home");
    await mkdir(join(home, "designs", "s1"), { recursive: true });
    await writeFile(join(home, "designs", "s1", "own.html"), "<p>own</p>");
    expect(await resolveDesignPath(join(home, "designs", "s1"), "own.html", { strictRoot: true })).toMatchObject({ ok: true });
    const fake = join(root, "fake-home");
    await mkdir(fake);
    await mkdir(join(outside, "s1"));
    await writeFile(join(outside, "s1", "page.html"), "<p>elsewhere</p>");
    await symlink(outside, join(fake, "designs"));
    expect(await resolveDesignPath(join(fake, "designs", "s1"), "page.html", { strictRoot: true })).toEqual({ ok: false, code: "session_unknown" });
    expect(await resolveDesignPath(join(fake, "designs", "s1"), "page.html")).toMatchObject({ ok: true });
    expect(strictDesignRoot({ chat: true })).toBe(true);
    expect(strictDesignRoot({ scratch: true })).toBe(true);
    expect(strictDesignRoot({})).toBe(false);
  });
});

function setup(opts: Partial<SessionManagerOptions> & { llm?: FakeLlm } = {}) {
  const llm = opts.llm ?? createFakeLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    toolsFactory: createTools,
    taskTools: false,
    questionTool: false,
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
    designsDir: join(root, "home", "designs"),
    maxConcurrent: 10,
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { llm, manager, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settled(m: SessionManager, id: string) {
  for (let i = 0; i < 1500; i++) {
    const s = m.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: session ${id} settles`);
}
const results = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
const shows = (events: ServerMessage[]) => events.filter((e): e is Extract<ServerMessage, { t: "designShow" }> => e.t === "designShow");
const show = (path: string) => ({ name: "design_show", args: { path } });

describe("design_show", () => {
  test("a drawing of the working folder is shown to every client; no permission asked, even in Ask", async () => {
    const { manager, llm, events } = setup();
    llm.reply({ toolCalls: [show("site/landing.html")] }, { text: ["Готово."] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "draw", model: "m", permissionMode: "ask" });
    const end = await settled(manager, s.id);
    expect(end.status).toBe("done");
    expect(events.some((e) => e.t === "permissionRequest")).toBe(false);
    expect(shows(events)).toEqual([{ t: "designShow", id: s.id, path: join(cwd, "site", "landing.html") }]);
    const [r] = results(manager, s.id);
    expect(r).toMatchObject({ isError: false, text: "Shown in the preview: site/landing.html" });
  });

  test("outside the folder, a symlink out, not HTML, missing: an error the model reads, no event", async () => {
    const { manager, llm, events } = setup();
    await symlink(join(outside, "secret.html"), join(cwd, "escape.html"));
    llm.reply(
      { toolCalls: [show("../elsewhere/secret.html")] },
      { toolCalls: [show("escape.html")] },
      { toolCalls: [show("notes.txt")] },
      { toolCalls: [show("nope.html")] },
      { text: ["ok"] },
    );
    const s = await manager.create({ cwd, inPlace: true, prompt: "draw", model: "m", permissionMode: "bypass" });
    await settled(manager, s.id);
    expect(shows(events)).toEqual([]);
    const texts = results(manager, s.id).map((r) => [r.isError, r.text]);
    expect(texts).toEqual([
      [true, "design_show: the file is outside the session's folder; write the drawing inside it"],
      [true, "design_show: the file is outside the session's folder; write the drawing inside it"],
      [true, "design_show: only a .html or .htm file can be shown"],
      [true, "design_show: no such file; write it first"],
    ]);
  });

  test("a chat shows from its own drawings folder, not from its working folder", async () => {
    const { manager, llm, events } = setup();
    const s0 = await manager.create({ cwd: "", prompt: "hi", model: "m", permissionMode: "bypass", chat: true });
    await settled(manager, s0.id);
    const folder = join(root, "home", "designs", s0.id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "poster.html"), "<svg></svg>");
    expect(manager.designRootOf(manager.get(s0.id)!)).toBe(folder);
    expect(await manager.showDesign(s0.id, "poster.html")).toEqual({ ok: true, path: join(folder, "poster.html"), root: folder });
    expect(await manager.showDesign(s0.id, join(cwd, "site", "landing.html"))).toEqual({ ok: false, code: "outside" });
    expect(shows(events)).toEqual([{ t: "designShow", id: s0.id, path: join(folder, "poster.html") }]);
    void llm;
  });

  test("a chat shows the drawing its `design_write` just wrote (DES-142 and DES-144 share the folder)", async () => {
    const { manager, llm, events } = setup({ htmlAfterWrite: () => undefined });
    llm.reply({ toolCalls: [{ name: "design_write", args: { name: "poster", html: "<svg></svg>" } }] }, { toolCalls: [show("poster.html")] }, { text: ["Готово."] });
    const s = await manager.create({ cwd: "", prompt: "нарисуй постер", model: "m", permissionMode: "ask", chat: true });
    const end = await settled(manager, s.id);
    expect(end.status).toBe("done");
    expect(events.some((e) => e.t === "permissionRequest")).toBe(false);
    const file = join(root, "home", "designs", s.id, "poster.html");
    expect(shows(events)).toEqual([{ t: "designShow", id: s.id, path: file }]);
    expect(results(manager, s.id).map((r) => [r.toolName, r.isError])).toEqual([
      ["design_write", false],
      ["design_show", false],
    ]);
  });

  test("in every session: a project, a chat; off with the option", async () => {
    const { manager, llm } = setup();
    llm.reply({ text: ["a"] }, { text: ["b"] });
    const project = await manager.create({ cwd, prompt: "x", model: "m", permissionMode: "bypass" });
    await settled(manager, project.id);
    const chat = await manager.create({ cwd: "", prompt: "y", model: "m", permissionMode: "bypass", chat: true });
    await settled(manager, chat.id);
    const toolNames = (n: number) => (llm.calls[n]!.tools ?? []).map((t) => t.name);
    expect(toolNames(0)).toContain("design_show");
    expect(toolNames(1)).toContain("design_show");
    const off = setup({ drawingTools: false });
    off.llm.reply({ text: ["c"] });
    const s = await off.manager.create({ cwd, prompt: "z", model: "m", permissionMode: "bypass" });
    await settled(off.manager, s.id);
    expect((off.llm.calls[0]!.tools ?? []).map((t) => t.name)).not.toContain("design_show");
  });

  test("protocol 35 has the event", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(35);
  });
});

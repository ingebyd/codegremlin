// Installing and updating on Windows (WIN-249) against folders in a temp folder and a system of the test's own: which
// version is in place and open at the end, whatever goes wrong on the way.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HOME_MARK } from "./windows-acl.ts";
import { claimUpdateFolder, close, closeProgram, commandIn, daemonIn, dataInside, fileListIn, foreignFiles, install, ownsUpdateFolder, prepare, PROBE_ARGUMENT, probe, purge, resume, SETUP, setupFiles, START_MS, update, type SetupSystem, type UpdateJob } from "./windows-setup.ts";

const EXE = "Code Gremlin.exe";
let dir: string;
let app: string;
let home: string;
let files: ReturnType<typeof setupFiles>;

const version = (at: string) => (existsSync(join(at, EXE)) ? readFileSync(join(at, EXE), "utf8") : null);
function unpack(at: string, v: string) {
  for (const file of [join(at, EXE), daemonIn(at)]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, v);
  }
  writeFileSync(fileListIn(at), JSON.stringify([EXE, "Uninstall.exe", "bin/gremlin.exe", "resources/app-files.json", "resources/daemon/code-gremlin-daemon.exe"]));
}
const held = (path: string) => Object.assign(new Error(`EBUSY: ${path}`), { code: "EBUSY" });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "win-setup-")));
  app = join(dir, "Code Gremlin");
  home = join(dir, "home");
  files = setupFiles(app);
  claimUpdateFolder(app);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface World {
  sys: SetupSystem;
  /** Programs that run: their path, and whether they end when the app is asked to quit. */
  running: { pid: number; path: string; stays?: boolean }[];
  opened: string[];
  told: string[];
  login: Map<string, string>;
  registered: number;
  killed: number;
}

interface Behaviour {
  /** What version `v` does when it starts for good. */
  start?(v: string): "works" | "refused" | "ends" | "hangs" | "no daemon";
  /** Why the probe of a version fails. */
  blocked?(v: string): boolean;
  move?(from: string, to: string): void;
  parentStays?: boolean;
}

function world(b: Behaviour = {}): World {
  let time = 0;
  let pid = 100;
  const w: World = { running: [], opened: [], told: [], login: new Map(), registered: 0, killed: 0, sys: undefined as never };
  const drop = (p: World["running"][number]) => void (w.running = w.running.filter((x) => x !== p));
  w.sys = {
    programs: () => w.running,
    async run(file, args) {
      const v = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (args[0] === "--quit-app") {
        for (const p of w.running.filter((x) => basename(x.path) === EXE && !x.stays)) drop(p);
        return { code: 0, out: "" };
      }
      if (args.includes("--register")) {
        w.registered++;
        return { code: 0, out: "" };
      }
      if (b.blocked?.(v)) throw new Error("spawn UNKNOWN");
      if (args[0] === "cli") return { code: 0, out: `code-gremlin ${v} (protocol 1)\n` };
      if (args[0]?.startsWith(PROBE_ARGUMENT)) writeFileSync(args[0].slice(PROBE_ARGUMENT.length), v);
      return { code: 0, out: "" };
    },
    start(file) {
      const v = readFileSync(file, "utf8");
      w.opened.push(`${v} in ${basename(dirname(file))}`);
      const does = b.start?.(v) ?? "works";
      if (does === "refused") return { ended: Promise.reject(new Error("spawn UNKNOWN")), kill() {} };
      if (does === "ends") return { ended: Promise.resolve(3), kill() {} };
      const p = { pid: ++pid, path: file, stays: does === "hangs" };
      w.running.push(p);
      if (existsSync(files.folder) && does === "works") writeFileSync(files.started, JSON.stringify({ version: v, ok: true }));
      if (does === "no daemon") writeFileSync(files.started, JSON.stringify({ version: v, ok: false, detail: "start_timeout" }));
      return {
        ended: new Promise(() => {}),
        kill() {
          w.killed++;
          drop(p);
        },
      };
    },
    daemonOf: async () => null,
    stopDaemon: async () => true,
    parentGone: async () => !b.parentStays,
    async move(from, to) {
      b.move?.(from, to);
      renameSync(from, to);
    },
    remove: async (path) => rmSync(path, { recursive: true, force: true }),
    atLogin: (name, command) => void (command === null ? w.login.delete(name) : w.login.set(name, command)),
    tell: (_title, text) => void w.told.push(text),
    sleep: async (ms) => void (time += ms),
    now: () => time,
    log: () => {},
  };
  return w;
}

const job = (): UpdateJob => ({ app, exe: EXE, from: "1", to: "2", installer: join(files.downloads, "setup.exe"), language: "en" });
function updating() {
  unpack(app, "1");
  unpack(files.stage, "2");
  mkdirSync(files.downloads, { recursive: true });
  writeFileSync(files.helper, "helper");
  writeFileSync(job().installer, "installer");
  claimUpdateFolder(app);
  writeFileSync(files.job, JSON.stringify(job()));
}
const failure = () => (existsSync(files.failure) ? JSON.parse(readFileSync(files.failure, "utf8")) : null);

test("update: the new version works, the old one goes, «Installed apps» gets the new version", async () => {
  updating();
  const w = world();
  await update(w.sys, job(), home);
  expect(version(app)).toBe("2");
  expect(w.opened).toEqual(["2 in Code Gremlin"]);
  expect(w.registered).toBe(1);
  for (const gone of [files.old, files.stage, job().installer, files.job, files.started]) expect(existsSync(gone)).toBe(false);
  expect(w.login.size).toBe(0);
  expect(failure()).toBeNull();
});

test.each(["refused", "ends", "hangs", "no daemon"] as const)("update: the new version does not start (%s): the old one is back, open, and knows why", async (what) => {
  updating();
  const w = world({ start: (v) => (v === "2" ? what : "works") });
  await update(w.sys, job(), home);
  expect(version(app)).toBe("1");
  expect(w.opened).toEqual(["2 in Code Gremlin", "1 in Code Gremlin"]);
  expect(failure()).toMatchObject({ code: "not_started", to: "2" });
  expect(failure().detail).toContain({ refused: "did not start", ends: "code 3", hangs: `${START_MS / 1000} seconds`, "no daemon": "start_timeout" }[what]);
  expect(w.killed).toBe(what === "hangs" ? 1 : 0);
  expect(existsSync(files.old)).toBe(false);
  expect(existsSync(files.job)).toBe(false);
  expect(w.login.size).toBe(0);
  expect(w.registered).toBe(0);
});

test("update: another program holds the app's folder: nothing moved, the old one is open", async () => {
  updating();
  const w = world({ move: (from) => { if (from === app) throw held(from); } });
  await update(w.sys, job(), home);
  expect(version(app)).toBe("1");
  expect(w.opened).toEqual(["1 in Code Gremlin"]);
  expect(failure()).toMatchObject({ code: "in_use" });
  expect(w.login.size).toBe(0);
});

test("update: the new folder cannot take the place: the old one returns to it", async () => {
  updating();
  const w = world({ move: (from) => { if (from === files.stage) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } });
  await update(w.sys, job(), home);
  expect(version(app)).toBe("1");
  expect(w.opened).toEqual(["1 in Code Gremlin"]);
  expect(failure()).toMatchObject({ code: "install_failed", detail: "ENOSPC" });
});

test("update: the way back is blocked too: the old version opens from where it is and returns at the next login", async () => {
  updating();
  let blocked = true;
  const w = world({ start: (v) => (v === "2" ? "ends" : "works"), move: (from) => { if (blocked && existsSync(files.old) && from === app) throw held(from); } });
  await update(w.sys, job(), home);
  expect(w.opened.at(-1)).toBe("1 in old");
  expect(w.told[0]).toContain(files.old);
  expect([...w.login.values()]).toEqual([`"${files.helper}" setup resume "${app}"`]);
  // Windows takes the entry out before it runs it. Still held: the old version opens again, the next login tries again.
  const login = () => ((w.running = []), w.login.clear(), resume(w.sys, app, home));
  await login();
  expect(w.opened.at(-1)).toBe("1 in old");
  expect([...w.login.values()]).toEqual([`"${files.helper}" setup resume "${app}"`]);
  blocked = false;
  await login();
  expect(version(app)).toBe("1");
  expect(w.login.size).toBe(0);
  expect(existsSync(files.job)).toBe(false);
});

test("resume: the computer went off before anything moved: the update is over, the app as it was", async () => {
  updating();
  await resume(world().sys, app, home);
  expect(version(app)).toBe("1");
  expect([files.job, files.stage].map((f) => existsSync(f))).toEqual([false, false]);
});

test("update: the person kept the app open: nothing changes", async () => {
  updating();
  const w = world({ parentStays: true });
  await update(w.sys, job(), home);
  expect(version(app)).toBe("1");
  expect(w.opened).toEqual([]);
  expect(existsSync(files.job)).toBe(false);
});

test("resume after the computer went off: half-way goes back, a version that had started stays", async () => {
  updating();
  renameSync(app, files.old);
  await resume(world().sys, app, home);
  expect(version(app)).toBe("1");
  expect(failure()).toMatchObject({ code: "not_started", detail: "the update was interrupted" });

  updating();
  renameSync(app, files.old);
  renameSync(files.stage, app);
  writeFileSync(files.started, JSON.stringify({ version: "2", ok: true }));
  await resume(world().sys, app, home);
  expect(version(app)).toBe("2");
  expect(existsSync(files.old)).toBe(false);
});

const options = () => ({ app, exe: EXE, version: "2", home });

test("install: into an empty place, with the command next to it", async () => {
  unpack(files.setupStage, "2");
  expect(await install(world().sys, options())).toEqual({ code: SETUP.ok });
  expect(version(app)).toBe("2");
  expect(readFileSync(commandIn(app), "utf8")).toBe("2");
  expect(existsSync(files.folder)).toBe(false);
});

test("install: over a running app: it is asked to quit first", async () => {
  unpack(app, "1");
  unpack(files.setupStage, "2");
  const w = world();
  w.running.push({ pid: 1, path: join(app, EXE) });
  expect(await install(w.sys, options())).toEqual({ code: SETUP.ok });
  expect(w.running).toEqual([]);
  expect(version(app)).toBe("2");
});

test("install: an app that does not quit, a version that is blocked, somebody's folder: the place stays as it was", async () => {
  unpack(app, "1");
  unpack(files.setupStage, "2");
  const w = world();
  w.running.push({ pid: 1, path: join(app, EXE), stays: true });
  expect(await install(w.sys, options())).toEqual({ code: SETUP.inUse, detail: EXE });
  expect(version(app)).toBe("1");

  expect(await install(world({ blocked: (v) => v === "2" }).sys, options())).toMatchObject({ code: SETUP.blocked });
  expect(version(app)).toBe("1");

  rmSync(app, { recursive: true });
  mkdirSync(app);
  writeFileSync(join(app, "thesis.docx"), "mine");
  expect(await install(world().sys, options())).toMatchObject({ code: SETUP.foreign });
  expect(readFileSync(join(app, "thesis.docx"), "utf8")).toBe("mine");
});

test("the computer goes off while the new version is written down: the next login finishes", async () => {
  updating();
  const w = world();
  const run = w.sys.run;
  w.sys.run = async (file, args, ms) => {
    if (args.includes("--register")) expect([...w.login.values()]).toEqual([`"${files.helper}" setup resume "${app}"`]);
    return run(file, args, ms);
  };
  // A later version the app has downloaded meanwhile.
  writeFileSync(join(files.downloads, "later.exe"), "3");
  await update(w.sys, job(), home);
  expect(w.registered).toBe(1);
  expect(w.login.size).toBe(0);
  expect(existsSync(join(files.downloads, "later.exe"))).toBe(true);
});

test("a data folder inside the app's: nothing replaces or removes the app", async () => {
  unpack(app, "1");
  unpack(files.setupStage, "2");
  const data = join(app, "data");
  expect(dataInside(app, home, "data")).toBeNull();
  mkdirSync(data);
  expect(dataInside(app, home, "data")).toBe(data);
  expect(dataInside(app, home, undefined)).toBeNull();
  expect(await install(world().sys, { ...options(), home: data })).toEqual({ code: SETUP.dataInside, detail: data });
  expect(await close(world().sys, app, EXE, data)).toEqual({ code: SETUP.dataInside, detail: data });
  expect(version(app)).toBe("1");
});

test("the version that runs from where it was put aside is closed before it is replaced or removed", async () => {
  unpack(files.old, "1");
  unpack(files.setupStage, "2");
  const w = world();
  w.running.push({ pid: 1, path: join(files.old, EXE), stays: true });
  expect(await close(w.sys, app, EXE, home)).toEqual({ code: SETUP.inUse, detail: EXE });
  expect(await install(w.sys, options())).toEqual({ code: SETUP.inUse, detail: EXE });
  expect(version(files.old)).toBe("1");
  w.running = [{ pid: 1, path: join(files.old, EXE) }];
  expect(await install(w.sys, options())).toEqual({ code: SETUP.ok });
  expect(w.running).toEqual([]);
  expect(version(app)).toBe("2");
});

test("install: while an update is under way", async () => {
  updating();
  const w = world();
  w.running.push({ pid: 1, path: files.helper });
  expect(await install(w.sys, options())).toEqual({ code: SETUP.busy });
  expect(await close(w.sys, app, EXE, home)).toEqual({ code: SETUP.busy });
});

test("install: the app quits for its own update at that moment: the update goes on, with the version it checked", async () => {
  updating();
  unpack(files.setupStage, "3");
  const w = world();
  w.running.push({ pid: 1, path: join(app, EXE) });
  const run = w.sys.run;
  w.sys.run = async (file, args, ms) => {
    if (args[0] === "--quit-app") w.running.push({ pid: 2, path: files.helper });
    return run(file, args, ms);
  };
  expect(await install(w.sys, { ...options(), version: "3" })).toEqual({ code: SETUP.busy });
  expect([version(app), version(files.stage)]).toEqual(["1", "2"]);
});

test("closing: a daemon is stopped through its channel, only when it runs from this folder; a `gremlin` at work is left", async () => {
  unpack(app, "1");
  const w = world();
  const asked: number[] = [];
  w.sys.daemonOf = async () => ({ pid: 7, token: "t" });
  w.sys.stopDaemon = async ({ pid }) => {
    asked.push(pid);
    w.running = w.running.filter((p) => p.pid !== pid);
    return true;
  };
  w.running = [{ pid: 7, path: daemonIn(app) }, { pid: 8, path: commandIn(app) }];
  // The uninstaller runs the daemon of the folder it removes: it does not wait for itself.
  w.running.push({ pid: process.pid, path: daemonIn(app) });
  expect(await closeProgram(w.sys, app, EXE, home)).toEqual([]);
  expect(asked).toEqual([7]);
  // The daemon of the same data folder, of another copy of the app.
  w.running = [{ pid: 7, path: join(dir, "Other", "code-gremlin-daemon.exe") }];
  await closeProgram(w.sys, app, EXE, home);
  expect(asked).toEqual([7]);
});

test("probe: another version than the release's is refused", async () => {
  unpack(files.stage, "3");
  expect(await probe(world().sys, files.stage, EXE, "2")).toContain("the daemon answered");
  expect(await probe(world().sys, files.stage, EXE, "3")).toBeNull();
});

test("purge: the app's own data folder goes, one others work in stays", async () => {
  const userData = join(dir, "window data");
  for (const d of [home, userData]) mkdirSync(d);
  writeFileSync(join(home, "config.json"), "{}");
  writeFileSync(join(home, "report.docx"), "mine");
  expect(await purge(world().sys, home, userData)).toMatchObject({ code: SETUP.foreign });
  expect(existsSync(userData)).toBe(true);
  rmSync(join(home, "report.docx"));
  // Names anybody may use are no proof.
  mkdirSync(join(home, "images"));
  expect(await purge(world().sys, home, userData)).toMatchObject({ code: SETUP.foreign });
  expect(existsSync(join(home, "images"))).toBe(true);
  writeFileSync(join(home, "memory.sqlite"), "");
  // Nor is a file only the app makes, without the mark the app leaves in a folder of its own (WIN-254).
  expect(await purge(world().sys, home, userData)).toMatchObject({ code: SETUP.foreign });
  expect(existsSync(join(home, "memory.sqlite"))).toBe(true);
  writeFileSync(join(home, HOME_MARK), "");
  expect(await purge(world().sys, home, userData)).toEqual({ code: SETUP.ok });
  expect(existsSync(home) || existsSync(userData)).toBe(false);
});

test("files of somebody else in the app's folder: no update and no installation moves them (WIN-255)", async () => {
  updating();
  unpack(files.setupStage, "2");
  expect(await foreignFiles(app)).toEqual([]);
  expect(await prepare(world().sys, options())).toEqual({ code: SETUP.ok });
  // Next to the app's files, and in a folder both use.
  mkdirSync(join(app, "bin"));
  for (const name of ["notes.txt", "bin/mine.exe"]) writeFileSync(join(app, name), "mine");
  mkdirSync(join(app, "tools"));
  expect((await foreignFiles(app)).sort()).toEqual(["bin/mine.exe", "notes.txt", "tools"]);
  expect(await prepare(world().sys, options())).toMatchObject({ code: SETUP.foreign, detail: expect.stringContaining("notes.txt") });
  expect(await install(world().sys, options())).toMatchObject({ code: SETUP.foreign, detail: expect.stringContaining("notes.txt") });
  // They came after `prepare`: the old version opens again.
  const w = world();
  await update(w.sys, job(), home);
  expect([version(app), readFileSync(join(app, "notes.txt"), "utf8"), existsSync(files.old)]).toEqual(["1", "mine", false]);
  expect(w.opened).toEqual(["1 in Code Gremlin"]);
  expect(failure()).toMatchObject({ code: "install_failed", detail: expect.stringContaining("notes.txt") });
});

test("only the list of the version in the folder counts, not the new one's; without it nothing is known to be the app's (WIN-255)", async () => {
  updating();
  unpack(files.setupStage, "2");
  writeFileSync(join(app, "new.dll"), "mine");
  for (const at of [files.stage, files.setupStage]) writeFileSync(fileListIn(at), JSON.stringify([...JSON.parse(readFileSync(fileListIn(at), "utf8")), "new.dll"]));
  for (const step of [prepare, install]) expect(await step(world().sys, options())).toEqual({ code: SETUP.foreign, detail: "new.dll" });
  rmSync(join(app, "new.dll"));
  rmSync(fileListIn(app));
  for (const step of [prepare, install]) expect(await step(world().sys, options())).toMatchObject({ code: SETUP.foreign });
});

test("install: a file that came while the new version was checked is not moved either (WIN-255)", async () => {
  unpack(app, "1");
  unpack(files.setupStage, "2");
  const w = world();
  const run = w.sys.run;
  w.sys.run = async (file, args, ms) => {
    if (args[0] === "cli") writeFileSync(join(app, "late.txt"), "mine");
    return run(file, args, ms);
  };
  expect(await install(w.sys, options())).toEqual({ code: SETUP.foreign, detail: "late.txt" });
  expect([version(app), readFileSync(join(app, "late.txt"), "utf8")]).toEqual(["1", "mine"]);
});

test("the folder for updates: a new or empty one gets the mark, somebody else's does not, and nothing in it is removed (WIN-255)", async () => {
  expect(claimUpdateFolder(app)).toBe(true);
  updating();
  rmSync(files.mark);
  expect([claimUpdateFolder(app), ownsUpdateFolder(app)]).toEqual([false, false]);
  await resume(world().sys, app, home);
  expect([files.job, files.stage].map((f) => existsSync(f))).toEqual([true, true]);
  // A folder with the name of the mark is none.
  mkdirSync(files.mark);
  expect([claimUpdateFolder(app), ownsUpdateFolder(app)]).toEqual([false, false]);
  rmSync(files.folder, { recursive: true });
  mkdirSync(files.folder);
  expect([claimUpdateFolder(app), ownsUpdateFolder(app)]).toEqual([true, true]);
});

test("purge: an empty folder, a file and one that cannot be read stay; one that is gone already is no error (WIN-255)", async () => {
  const userData = join(dir, "window data");
  mkdirSync(userData);
  mkdirSync(home);
  expect(await purge(world().sys, home, userData)).toMatchObject({ code: SETUP.foreign });
  expect(existsSync(home)).toBe(true);
  rmSync(home, { recursive: true });
  writeFileSync(home, "mine");
  expect(await purge(world().sys, home, userData)).toMatchObject({ code: SETUP.foreign });
  expect([readFileSync(home, "utf8"), existsSync(userData)]).toEqual(["mine", true]);
  rmSync(home);
  // The app's own, but nobody can see that. A mode closes no folder on Windows.
  if (process.platform !== "win32") {
    mkdirSync(home);
    for (const name of ["memory.sqlite", HOME_MARK]) writeFileSync(join(home, name), "");
    chmodSync(home, 0);
    const closed = await purge(world().sys, home, userData);
    chmodSync(home, 0o700);
    expect(closed).toMatchObject({ code: SETUP.foreign });
    rmSync(home, { recursive: true });
  }
  expect(await purge(world().sys, home, userData)).toEqual({ code: SETUP.ok });
  expect(existsSync(userData)).toBe(false);
});

test.each(["refused at once", "refused after the folders moved"])("update: the registry is closed to the entry for the next login (%s): the old version still opens (WIN-255)", async (when) => {
  updating();
  const w = world({ start: (v) => (v === "2" ? "ends" : "works") });
  const write = w.sys.atLogin;
  w.sys.atLogin = (name, command) => {
    if (command === null || when === "refused at once") throw new Error("RegSetValueEx: 5");
    write(name, command);
  };
  await update(w.sys, job(), home);
  expect(version(app)).toBe("1");
  expect(w.opened.at(-1)).toBe("1 in Code Gremlin");
  expect(failure()).toMatchObject({ to: "2" });
});

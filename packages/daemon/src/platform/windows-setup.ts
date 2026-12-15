// Installing, updating and removing the app on Windows (WIN-249): `code-gremlin-daemon.exe setup <command>`. The installer
// (apps/desktop/build/installer.nsi) and the app (apps/desktop/src/main/updaterWindows.ts) call it, so the steps that may
// leave a person without a working app are in one place, with tests.
//
// A new version is always unpacked next to the old one first and has to start there (`probe`); only then the two folders
// change places, by renaming. The old one is removed last. After an in-app update the helper (a copy of the old version's
// daemon, outside both folders) waits until the new app says that it works, and puts the old one back if it does not.
//
// Nothing is ended by name or by a parent's pid: the app is asked by starting it with `--quit-app`, a daemon through its
// stop channel. A new version that hangs is ended through the process object the helper holds from starting it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, link, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import * as native from "node:path";
import { readDaemonInfo } from "../daemon-info.ts";
import { ownFolder } from "./windows-acl.ts";
import { isHeld } from "./windows-files.ts";

const { basename, dirname, join, resolve } = native;

/** Exit codes of the commands; installer.nsi has a message for each. */
export const SETUP = {
  ok: 0,
  failed: 1,
  /** Windows (or a virus scanner) did not let the new version start, or it started and ended with an error. */
  blocked: 10,
  /** The app, its daemon or another program still holds the old version. */
  inUse: 11,
  /** The folder to install to has something else in it. */
  foreign: 12,
  /** An update of the app is under way. */
  busy: 13,
  /** The data folder lies inside the app's folder, which is replaced and removed as a whole. */
  dataInside: 14,
} as const;

/** The daemon inside an installed app, and the same file under the command's name (a hard link, `linkCommand`). */
export const daemonIn = (app: string) => join(app, "resources", "daemon", "code-gremlin-daemon.exe");
export const commandFolder = (app: string) => join(app, "bin");
export const commandIn = (app: string) => join(commandFolder(app), "gremlin.exe");

/** Arguments of the app itself: quit a running one; start, write the version to a file and end. */
export const QUIT_ARGUMENT = "--quit-app";
export const PROBE_ARGUMENT = "--probe=";

/** Where a new version waits, next to the installed app and so on the same drive: folders change places by a rename. */
export function setupFiles(app: string) {
  const folder = `${app}.update`;
  return {
    folder,
    /** Only the app makes it: without it what is in the folder is somebody else's (also in installer.nsi). */
    mark: join(folder, ".code-gremlin-update"),
    /** Downloaded installers (updater.ts). */
    downloads: join(folder, "download"),
    stage: join(folder, "new"),
    /** The same for the installer the person runs: it never touches what an in-app update has checked. */
    setupStage: join(folder, "install"),
    old: join(folder, "old"),
    helper: join(folder, "helper.exe"),
    job: join(folder, "job.json"),
    /** From the new app to the helper: `StartReport`. */
    started: join(folder, "started.json"),
    /** For the old app when it is back: `UpdateFailure`. */
    failure: join(folder, "failure.json"),
    log: join(folder, "update.log"),
  };
}

/** Whether `<app>.update` is the app's: nothing in another one is removed or used. */
export function ownsUpdateFolder(app: string): boolean {
  try {
    return lstatSync(setupFiles(app).mark).isFile();
  } catch {
    return false;
  }
}

/** Makes the folder, or takes an empty one, and leaves the mark. False: it holds something of somebody else's. */
export function claimUpdateFolder(app: string): boolean {
  if (ownsUpdateFolder(app)) return true;
  const { folder, mark } = setupFiles(app);
  mkdirSync(folder, { recursive: true });
  if (readdirSync(folder).length > 0) return false;
  writeFileSync(mark, "Code Gremlin keeps its updates in this folder and empties it.\n");
  return true;
}

/** The files a build put in its folder, with `/` (apps/desktop/scripts/win-build.ts writes the list). */
export const fileListIn = (app: string) => join(app, "resources", "app-files.json");

/**
 * What is in the app's folder and did not come with it, by the list of the version there: the folder may be one the person
 * unpacked the app into. Without that list nothing is known to be the app's. The list of the version that replaces it says
 * nothing: a file of the same name may be the person's.
 */
export async function foreignFiles(app: string): Promise<string[]> {
  const files = new Set<string>();
  const folders = new Set<string>();
  for (const name of readJson<string[]>(fileListIn(app)) ?? []) {
    const parts = name.toLowerCase().split("/");
    files.add(parts.join("/"));
    for (let n = 1; n < parts.length; n++) folders.add(parts.slice(0, n).join("/"));
  }
  const foreign: string[] = [];
  const look = async (at: string): Promise<void> => {
    const entries = await readdir(join(app, at), { withFileTypes: true }).catch(() => null);
    // Not readable: nobody knows what is there.
    if (!entries) return void foreign.push(at || app);
    for (const e of entries) {
      const path = at ? `${at}/${e.name}` : e.name;
      if (e.isDirectory() && folders.has(path.toLowerCase())) await look(path);
      else if (e.isDirectory() || !files.has(path.toLowerCase())) foreign.push(path);
    }
  };
  await look("");
  return foreign;
}
const someOf = (names: string[]) => names.slice(0, 5).join(", ") + (names.length > 5 ? ", ..." : "");

export interface UpdateJob {
  app: string;
  /** File name of the app's program. */
  exe: string;
  from: string;
  to: string;
  /** The installer the new version came from: it writes the version into «Installed apps» once the new one works. */
  installer: string;
  language: "ru" | "en";
}

/** What the new app found when it started: its window got a working daemon, or why not. */
export type StartReport = { version: string; ok: true } | { version: string; ok: false; detail: string };

export interface UpdateFailure {
  code: "not_started" | "in_use" | "install_failed";
  to: string;
  detail?: string;
}

interface Started {
  /** The exit code; rejects when it could not start. */
  ended: Promise<number | null>;
  /** Ends it through the handle kept from its start. */
  kill(): void;
}

/** What the steps ask of the system (tests give their own). */
export interface SetupSystem {
  programs(): { pid: number; path: string }[];
  /** Runs a program to its end; rejects when it cannot start or takes too long (it is ended then). */
  run(file: string, args: string[], timeoutMs: number, env?: Record<string, string>): Promise<{ code: number | null; out: string }>;
  /** Starts a program that goes on after this one. */
  start(file: string, args: string[]): Started;
  daemonOf(home: string): Promise<{ pid: number; token: string } | null>;
  stopDaemon(target: { pid: number; token: string }): Promise<boolean>;
  /** Waits for the program that started this one to end. False: it did not in time. */
  parentGone(timeoutMs: number): Promise<boolean>;
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Runs `command` once at the next login of the user; null takes it back. */
  atLogin(name: string, command: string | null): void;
  tell(title: string, text: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

const QUIT_MS = 30_000;
const DAEMON_STOP_MS = 20_000;
const HELD_MS = 30_000;
const PROBE_MS = 90_000;
/** The first start of a new version: Windows and virus scanners read all of it then. */
export const START_MS = 120_000;
const PARENT_MS = 180_000;
/** Only this app makes a file of one of these names; `images` or `config.json` may be anybody's. */
const DATA_MARK = /^(memory\.sqlite|daemon-start\.lock|daemon-headless\.log)$/i;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const key = (path: string) => path.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
const same = (a: string, b: string) => key(a) === key(b);
const below = (path: string, folder: string) => key(path).startsWith(`${key(folder)}\\`);
const real = (path: string) => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

async function until(sys: SetupSystem, done: () => boolean, ms: number): Promise<boolean> {
  for (const end = sys.now() + ms; ; await sys.sleep(250)) {
    if (done()) return true;
    if (sys.now() >= end) return false;
  }
}

/** Renames a folder; while a program (a virus scanner, the last process of the app) still holds it, again for `ms`. */
async function moveHeld(sys: SetupSystem, from: string, to: string, ms: number): Promise<void> {
  for (const end = sys.now() + ms; ; await sys.sleep(500)) {
    try {
      return await sys.move(from, to);
    } catch (err) {
      if (!isHeld(err) || sys.now() >= end) throw err;
    }
  }
}

/**
 * Ends the app installed in `app` and the daemon of `home` when it runs from there, each as a normal stop: the windows save
 * their drafts, the daemon its sessions. The names of the programs that still run from there. A `gremlin` at work in a
 * terminal is not waited for: it does not keep the folder from being renamed.
 */
export async function closeProgram(sys: SetupSystem, app: string, exe: string, home: string): Promise<string[]> {
  const folder = real(app);
  const main = join(folder, exe);
  // Not this program itself: the uninstaller asks the daemon of the very folder it is about to remove.
  const running = () => sys.programs().filter((p) => p.pid !== process.pid && (below(p.path, folder) || below(p.path, app)) && !same(basename(p.path), "gremlin.exe"));
  const runs = (file: string) => running().some((p) => same(basename(p.path), basename(file)));
  if (runs(main)) {
    sys.log("asking the app to quit");
    await sys.run(join(app, exe), [QUIT_ARGUMENT], 20_000).catch((err) => sys.log(`the app was not asked to quit: ${message(err)}`));
    await until(sys, () => !runs(main), QUIT_MS);
  }
  // Read after the app: its own daemon ended with it, one a `gremlin` started did not.
  const daemon = await sys.daemonOf(home).catch(() => null);
  if (daemon && running().some((p) => p.pid === daemon.pid)) {
    sys.log("asking the daemon to stop");
    if (await sys.stopDaemon(daemon)) await until(sys, () => !running().some((p) => p.pid === daemon.pid), DAEMON_STOP_MS);
  }
  await until(sys, () => running().length === 0, 5000);
  return [...new Set(running().map((p) => basename(p.path)))];
}

/** Whether the version unpacked in `dir` starts here: its daemon and its app each tell their version. Null, or why not. */
export async function probe(sys: SetupSystem, dir: string, exe: string, version: string): Promise<string | null> {
  try {
    const daemon = await sys.run(daemonIn(dir), ["cli", "--version"], PROBE_MS);
    if (daemon.code !== 0 || !daemon.out.startsWith(`code-gremlin ${version} `)) return `the daemon answered ${JSON.stringify(daemon.out.trim().slice(0, 200))} (exit ${daemon.code})`;
  } catch (err) {
    return `the daemon did not start: ${message(err)}`;
  }
  const answer = `${dir}.probe`;
  try {
    rmSync(answer, { force: true });
    const app = await sys.run(join(dir, exe), [`${PROBE_ARGUMENT}${answer}`], PROBE_MS);
    const told = existsSync(answer) ? readFileSync(answer, "utf8") : null;
    return app.code === 0 && told === version ? null : `the app answered ${JSON.stringify(told)} (exit ${app.code})`;
  } catch (err) {
    return `the app did not start: ${message(err)}`;
  } finally {
    rmSync(answer, { force: true });
  }
}

/** Gives the daemon's file its second name, `bin\gremlin.exe`, the command of a terminal. A copy where a drive has no links. */
export async function linkCommand(app: string): Promise<void> {
  const command = commandIn(app);
  if (existsSync(command)) return;
  mkdirSync(dirname(command), { recursive: true });
  await link(daemonIn(app), command).catch(() => copyFile(daemonIn(app), command));
}

/** Puts `fresh` in the place of `app`, which moves to `old`. When it fails, `app` is where it was. */
async function swap(sys: SetupSystem, app: string, fresh: string, old: string): Promise<void> {
  const had = existsSync(app);
  if (had) {
    await sys.remove(old);
    await moveHeld(sys, app, old, HELD_MS);
  }
  try {
    await moveHeld(sys, fresh, app, HELD_MS);
  } catch (err) {
    if (had) await moveHeld(sys, old, app, HELD_MS);
    throw err;
  }
}

/**
 * A data folder inside the app's own one: `GREMLIN_HOME` named so, also from the app's folder, which is the current one of
 * an app the Start menu opened. Nothing replaces or removes that folder then: the chats would go with it.
 */
export function dataInside(app: string, home: string, named = process.env.GREMLIN_HOME): string | null {
  const inside = (dir: string) => [app, real(app)].some((a) => same(dir, a) || below(dir, a) || below(real(dir), a));
  return [home, ...(named ? [resolve(app, named)] : [])].find((dir) => inside(dir) && existsSync(dir)) ?? null;
}

/** Closes the installed app and, after an update that could not be taken back, the version that runs from `old`. */
async function closeAll(sys: SetupSystem, app: string, exe: string, home: string): Promise<string[]> {
  const { old } = setupFiles(app);
  return [...(await closeProgram(sys, app, exe, home)), ...(existsSync(old) ? await closeProgram(sys, old, exe, home) : [])];
}

export interface InstallOptions {
  app: string;
  exe: string;
  version: string;
  home: string;
}

const helperRuns = (sys: SetupSystem, app: string) => {
  const { helper } = setupFiles(app);
  return sys.programs().some((p) => same(p.path, helper) || same(p.path, real(helper)));
};

/** For the installer: the version in `setupStage` takes the place of the one in `app`, or of nothing. */
export async function install(sys: SetupSystem, { app, exe, version, home }: InstallOptions): Promise<{ code: number; detail?: string }> {
  const files = setupFiles(app);
  if (helperRuns(sys, app)) return { code: SETUP.busy };
  const names = existsSync(app) ? await readdir(app) : [];
  // Somebody's own folder is never put aside and removed.
  if (names.length > 0 && !existsSync(daemonIn(app))) return { code: SETUP.foreign, detail: app };
  const data = dataInside(app, home);
  if (data) return { code: SETUP.dataInside, detail: data };
  const foreign = names.length > 0 ? await foreignFiles(app) : [];
  if (foreign.length > 0) return { code: SETUP.foreign, detail: someOf(foreign) };
  const bad = await probe(sys, files.setupStage, exe, version);
  if (bad) return { code: SETUP.blocked, detail: bad };
  await linkCommand(files.setupStage);
  const held = await closeAll(sys, app, exe, home);
  if (held.length > 0) return { code: SETUP.inUse, detail: held.join(", ") };
  // The app quit for an update of its own meanwhile: its helper is at work now.
  if (helperRuns(sys, app)) return { code: SETUP.busy };
  // Again: the check of the new version and closing the app take a while.
  const late = names.length > 0 ? await foreignFiles(app) : [];
  if (late.length > 0) return { code: SETUP.foreign, detail: someOf(late) };
  try {
    await swap(sys, app, files.setupStage, files.old);
  } catch (err) {
    return { code: isHeld(err) ? SETUP.inUse : SETUP.failed, detail: message(err) };
  }
  // A broken update of before is over too. What is held stays for the next time.
  clearLogin(sys, app);
  for (const path of [files.job, files.old, files.folder]) await sys.remove(path).catch((err) => sys.log(`left: ${message(err)}`));
  return { code: SETUP.ok };
}

/** Before an in-app update quits the app: the version unpacked next to it has to start, and the app's folder is the app's alone. */
export async function prepare(sys: SetupSystem, { app, exe, version, home }: InstallOptions): Promise<{ code: number; detail?: string }> {
  const { stage } = setupFiles(app);
  const data = dataInside(app, home);
  if (data) return { code: SETUP.dataInside, detail: data };
  const foreign = await foreignFiles(app);
  if (foreign.length > 0) return { code: SETUP.foreign, detail: someOf(foreign) };
  const bad = await probe(sys, stage, exe, version);
  if (bad) return { code: SETUP.blocked, detail: bad };
  await linkCommand(stage);
  return { code: SETUP.ok };
}

/** For the uninstaller: the app and its daemon are closed, and no update is at work on their folder. */
export async function close(sys: SetupSystem, app: string, exe: string, home: string): Promise<{ code: number; detail?: string }> {
  if (helperRuns(sys, app)) return { code: SETUP.busy };
  const data = dataInside(app, home);
  if (data) return { code: SETUP.dataInside, detail: data };
  const held = await closeAll(sys, app, exe, home);
  if (held.length > 0) return { code: SETUP.inUse, detail: held.join(", ") };
  return { code: helperRuns(sys, app) ? SETUP.busy : SETUP.ok };
}

/** Until the old version is back or the new one works: every login of the user finishes the update. */
const finishAtLogin = (sys: SetupSystem, app: string) => sys.atLogin(loginName(app), `"${setupFiles(app).helper}" setup resume "${app}"`);
/** Never in the way of opening the app: an entry that stays finds no job at the next login and does nothing. */
function clearLogin(sys: SetupSystem, app: string): void {
  try {
    sys.atLogin(loginName(app), null);
  } catch (err) {
    sys.log(`the entry for the next login was left: ${message(err)}`);
  }
}
const loginName = (app: string) => `Code Gremlin update ${createHash("sha256").update(key(app)).digest("hex").slice(0, 8)}`;

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value)}\n`);
  renameSync(`${path}.tmp`, path);
}

const TEXTS = {
  ru: {
    title: "Code Gremlin",
    heldOld: (to: string, old: string) =>
      `Версия ${to} не запустилась, а вернуть прежнюю на место не удалось: папку приложения держит другая программа. Прежняя версия открыта из ${old}. На своё место она вернётся, когда вы снова войдёте в Windows.`,
    lost: "Не удалось открыть Code Gremlin после обновления. Запустите приложение из меню «Пуск» или установите его заново: чаты и настройки на месте.",
  },
  en: {
    title: "Code Gremlin",
    heldOld: (to: string, old: string) =>
      `Version ${to} did not start, and the previous one could not be put back: another program holds the app's folder. The previous version is open from ${old}. It goes back to its place when you sign in to Windows again.`,
    lost: "Code Gremlin could not be opened after the update. Start it from the Start menu or install it again: your chats and settings are in place.",
  },
};

/** Waits for the new app's word that it works. Null, or why it does not. */
async function waitStarted(sys: SetupSystem, job: UpdateJob, app: Started): Promise<string | null> {
  const files = setupFiles(job.app);
  let ended: string | null = null;
  app.ended.then(
    (code) => (ended = `the app ended with code ${code}`),
    (err) => (ended = `the app did not start: ${message(err)}`),
  );
  const main = join(real(job.app), job.exe);
  let report: StartReport | null = null;
  await until(
    sys,
    () => {
      report = readJson<StartReport>(files.started);
      if (report?.version !== job.to) report = null;
      // It ends at once when the person opened the app first: then that one reports.
      return report !== null || (ended !== null && !sys.programs().some((p) => same(p.path, main)));
    },
    START_MS,
  );
  const got = (report ?? readJson<StartReport>(files.started)) as StartReport | null;
  if (got?.version === job.to) return got.ok ? null : got.detail;
  return ended ?? `no word from the app in ${START_MS / 1000} seconds`;
}

/** The new version works: the old one goes, and «Installed apps» gets the new version. */
async function finish(sys: SetupSystem, job: UpdateJob): Promise<void> {
  const files = setupFiles(job.app);
  // Again when a virus scanner holds the file at that moment.
  for (let left = 3; left > 0 && existsSync(job.installer); left--) {
    const problem = await sys.run(job.installer, ["/S", "--register"], 60_000, { CODE_GREMLIN_APP_DIR: job.app }).then(({ code }) => (code === 0 ? null : `exit ${code}`), message);
    if (problem === null) break;
    sys.log(`the installer did not write the new version down: ${problem}`);
    if (left > 1) await sys.sleep(2000);
  }
  // The app may have a later version in `downloads` by now. The job goes after the old version, and the new one's word after
  // the job: whenever the computer goes off, the next login comes to the same end.
  for (const path of [files.old, files.stage, job.installer, files.failure, files.job, files.started]) await sys.remove(path).catch((err) => sys.log(`left: ${message(err)}`));
  clearLogin(sys, job.app);
}

/** The old version goes back to its place. False: it could not, and is still in `old`. */
async function goBack(sys: SetupSystem, job: UpdateJob): Promise<boolean> {
  const files = setupFiles(job.app);
  try {
    await sys.remove(files.stage).catch(() => {});
    if (existsSync(job.app)) await moveHeld(sys, job.app, existsSync(files.stage) ? `${files.stage}-${sys.now()}` : files.stage, HELD_MS);
    await moveHeld(sys, files.old, job.app, HELD_MS);
  } catch (err) {
    sys.log(`the old version could not be put back: ${message(err)}`);
    return false;
  }
  clearLogin(sys, job.app);
  await sys.remove(files.stage).catch(() => {});
  return true;
}

async function openApp(sys: SetupSystem, job: UpdateJob, dir: string): Promise<void> {
  const app = sys.start(join(dir, job.exe), []);
  // Long enough to see that Windows refused.
  const failed = await Promise.race([app.ended.then(() => false, () => true), sys.sleep(2000).then(() => false)]);
  const texts = TEXTS[job.language] ?? TEXTS.en;
  if (failed) sys.tell(texts.title, texts.lost);
}

/** The old version could not have its place back: it opens from where it is. The next login tries again. */
async function openAside(sys: SetupSystem, job: UpdateJob, detail: string): Promise<void> {
  const { old, failure } = setupFiles(job.app);
  writeJson(failure, { code: "not_started", to: job.to, detail } satisfies UpdateFailure);
  const texts = TEXTS[job.language] ?? TEXTS.en;
  sys.tell(texts.title, texts.heldOld(job.to, old));
  await openApp(sys, job, old);
}

/**
 * The helper of an in-app update: the old app has started it and quits. Ends with a working app open: the new one, or the
 * old one with the reason in `failure`.
 */
export async function update(sys: SetupSystem, job: UpdateJob, home: string): Promise<void> {
  const files = setupFiles(job.app);
  const open = (dir: string) => openApp(sys, job, dir);
  const keepOld = async (failure: UpdateFailure) => {
    sys.log(`${failure.code}: ${failure.detail ?? ""}`);
    writeJson(files.failure, failure);
    await sys.remove(files.job).catch(() => {});
    await open(job.app);
  };
  if (!(await sys.parentGone(PARENT_MS))) {
    // The person kept the app open: it goes on as it is.
    sys.log("the app did not quit: nothing was changed");
    await sys.remove(files.job).catch(() => {});
    return;
  }
  const held = await closeProgram(sys, job.app, job.exe, home);
  if (held.length > 0) return keepOld({ code: "in_use", to: job.to, detail: held.join(", ") });
  // Again: the app was open after `prepare` looked.
  const foreign = await foreignFiles(job.app);
  if (foreign.length > 0) return keepOld({ code: "install_failed", to: job.to, detail: `not the app's files in its folder: ${someOf(foreign)}` });
  await sys.remove(files.started).catch(() => {});
  // From here on the old version may be out of its place: a computer that goes off now puts it back at the next login.
  try {
    finishAtLogin(sys, job.app);
    await swap(sys, job.app, files.stage, files.old);
  } catch (err) {
    if (!existsSync(job.app) && existsSync(files.old)) return openAside(sys, job, message(err));
    clearLogin(sys, job.app);
    return keepOld({ code: isHeld(err) ? "in_use" : "install_failed", to: job.to, detail: message(err) });
  }
  sys.log(`starting ${job.to}`);
  const app = sys.start(join(job.app, job.exe), []);
  const bad = await waitStarted(sys, job, app);
  if (!bad) {
    sys.log(`${job.to} works`);
    return finish(sys, job);
  }
  sys.log(`${job.to} does not work: ${bad}`);
  const left = await closeProgram(sys, job.app, job.exe, home);
  if (left.length > 0) {
    app.kill();
    await until(sys, () => !sys.programs().some((p) => below(p.path, real(job.app))), 10_000);
  }
  if (await goBack(sys, job)) return keepOld({ code: "not_started", to: job.to, detail: bad });
  await openAside(sys, job, bad);
}

/** At the next login, when the helper did not get to its end (the computer went off): the same decision. */
export async function resume(sys: SetupSystem, app: string, home: string): Promise<void> {
  const files = setupFiles(app);
  const job = readJson<UpdateJob>(files.job);
  if (!job || !same(job.app, app) || !ownsUpdateFolder(app)) return;
  if (!existsSync(files.old)) {
    // It ended before anything moved, or after all of it.
    for (const path of [files.stage, files.job]) await sys.remove(path).catch((err) => sys.log(`left: ${message(err)}`));
    return;
  }
  // Windows took the entry out before it ran this: what is still held now is tried again at the login after.
  finishAtLogin(sys, app);
  const report = readJson<StartReport>(files.started);
  if (report?.ok && report.version === job.to && existsSync(daemonIn(app))) return finish(sys, job);
  await closeProgram(sys, app, job.exe, home);
  if (!(await goBack(sys, job))) return openAside(sys, job, "the update was interrupted");
  writeJson(files.failure, { code: "not_started", to: job.to, detail: "the update was interrupted" } satisfies UpdateFailure);
  await sys.remove(files.job).catch(() => {});
}

/**
 * What the uninstaller removes when the person asks for it: the data folder of the app, if it is the app's alone, and its
 * window data. A folder `GREMLIN_HOME` names needs more than the app's usual names in it: a file only the app makes. An
 * empty one, one that cannot be read and a file stay.
 */
export async function purge(sys: SetupSystem, home: string, userData: string): Promise<{ code: number; detail?: string }> {
  let gone = false;
  try {
    lstatSync(home);
  } catch (err) {
    gone = (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  const names = await readdir(home).catch(() => [] as string[]);
  const usual = same(home, join(homedir(), ".code-gremlin"));
  if (!gone && !usual && !(ownFolder(home, names, homedir()) && names.some((name) => DATA_MARK.test(name)))) return { code: SETUP.foreign, detail: home };
  try {
    for (const path of gone ? [userData] : [home, userData]) await sys.remove(path);
  } catch (err) {
    return { code: isHeld(err) ? SETUP.inUse : SETUP.failed, detail: message(err) };
  }
  return { code: SETUP.ok };
}

/** This computer. `log`: where the lines go besides the output. */
async function system(log: (line: string) => void): Promise<SetupSystem> {
  const win = await import("./windows-system.ts");
  const { windows } = await import("./windows.ts");
  const env = (more?: Record<string, string>) => ({ ...process.env, ...more });
  // Never in the folder of the app: a program's current folder cannot be renamed.
  const cwd = process.env.SystemRoot || "C:\\Windows";
  return {
    programs: win.runningPrograms,
    run: (file, args, timeoutMs, more) =>
      new Promise((resolve, reject) => {
        const child = spawn(file, args, { cwd, env: env(more), windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout!.setEncoding("utf8").on("data", (text: string) => (out += text));
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`${basename(file)} did not end in ${timeoutMs / 1000} seconds`));
        }, timeoutMs);
        child.once("error", (err) => (clearTimeout(timer), reject(err)));
        child.once("close", (code) => (clearTimeout(timer), resolve({ code, out })));
      }),
    start(file, args) {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(file, args, { cwd, env: env(), detached: true, stdio: "ignore" });
      } catch (err) {
        return { ended: Promise.reject(err), kill() {} };
      }
      const ended = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      ended.catch(() => {});
      return { ended, kill: () => void child.kill() };
    },
    daemonOf: (home) => readDaemonInfo(join(home, "daemon.json")),
    stopDaemon: windows.stopDaemon,
    parentGone: (ms) =>
      new Promise((resolve) => {
        // The app holds the other end for as long as it runs.
        const timer = setTimeout(() => resolve(false), ms);
        const gone = () => (clearTimeout(timer), resolve(true));
        process.stdin.on("end", gone).on("close", gone).on("error", gone).resume();
      }),
    move: (from, to) => rename(from, to),
    remove: (path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    atLogin: (name, command) => win.writeUserValue("Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce", name, command === null ? null : { type: win.REG_SZ, text: command }),
    tell: win.messageBox,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    log,
  };
}

const ENVIRONMENT = "Environment";

/** `setup path has|add|remove <folder>`: the user's PATH, and the programs that run now are told. Prints whether it has the folder. */
async function userPath(action: string | undefined, folder: string | undefined): Promise<number> {
  if (!folder) return SETUP.failed;
  const win = await import("./windows-system.ts");
  const { addToPath, pathHasFolder, removeFromPath } = await import("./windows-user-path.ts");
  const now = win.readUserValue(ENVIRONMENT, "Path");
  const text = now?.text ?? "";
  if (action === "add" || action === "remove") {
    const next = action === "add" ? addToPath(text, folder) : removeFromPath(text, folder);
    if (next !== text) {
      win.writeUserValue(ENVIRONMENT, "Path", next === "" ? null : { type: now?.type ?? win.REG_EXPAND_SZ, text: next });
      win.environmentChanged();
    }
    console.log(String(pathHasFolder(next, folder)));
    return SETUP.ok;
  }
  if (action !== "has") return SETUP.failed;
  console.log(String(pathHasFolder(text, folder)));
  return SETUP.ok;
}

/** `code-gremlin-daemon.exe setup ...`: the exit code. `home`: GREMLIN_HOME of this user. */
export async function runSetup([command, ...args]: string[], home: string): Promise<number> {
  if (process.platform !== "win32") {
    console.error("setup is for Windows only");
    return SETUP.failed;
  }
  if (command === "path") return userPath(args[0], args[1]);
  const told = ({ code, detail }: { code: number; detail?: string }) => {
    if (detail) console.log(detail);
    return code;
  };
  const [app, exe, version] = args;
  if (!app) return SETUP.failed;
  const sys = await system((line) => {
    if (!ownsUpdateFolder(app)) return;
    try {
      appendFileSync(setupFiles(app).log, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Without a log.
    }
  });
  switch (command) {
    case "install":
      return told(await install(sys, { app, exe: exe!, version: version!, home }));
    case "prepare":
      return told(await prepare(sys, { app, exe: exe!, version: version!, home }));
    case "close":
      return told(await close(sys, app, exe!, home));
    case "update": {
      const job = readJson<UpdateJob>(setupFiles(app).job);
      if (!job) return SETUP.failed;
      // The app waits for this line before it quits.
      process.stdout.write("ready\n");
      await update(sys, job, home);
      return SETUP.ok;
    }
    case "resume":
      await resume(sys, app, home);
      return SETUP.ok;
    case "purge":
      // Here `app` is the folder of the window's data.
      return told(await purge({ ...sys, log: () => {} }, home, app));
    default:
      return SETUP.failed;
  }
}

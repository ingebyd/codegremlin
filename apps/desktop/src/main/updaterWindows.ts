// The update on Windows (WIN-249), from the downloaded and checked installer on. The running version does all it can before
// it quits: the installer unpacks the new one next to it, and the new one has to start there. Then a copy of this version's
// daemon, the helper, takes over: it waits for the app to quit, lets the two folders change places, starts the new version
// and puts the old one back when that does not say within two minutes that it works (`reportStart`). The helper's side and
// the files between the two: packages/daemon/src/platform/windows-setup.ts.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve as absolute } from "node:path";
import { claimUpdateFolder, daemonIn, ownsUpdateFolder, SETUP, setupFiles, type StartReport, type UpdateFailure, type UpdateJob } from "@code-gremlin/client/node";
import type { DaemonStatus } from "../shared/api";
import type { Language } from "../shared/language";
import { asUpdateError, UpdateError, windowsReleases, type FailedUpdate, type UpdateTarget } from "./updater";

const UNPACK_MS = 10 * 60_000;
const PREPARE_MS = 4 * 60_000;
const HELPER_MS = 60_000;
/** How long the helper may need after this version said that it works: it writes the version down and removes the old one. */
const SETTLE_MS = 60_000;
/** Codes of the installer (build/installer.nsi): no space, files not written. */
const STORAGE_CODES = new Set([20, 21]);

const quiet = <T>(op: () => T): T | null => {
  try {
    return op();
  } catch {
    return null;
  }
};
const readJson = <T>(path: string): T | null => quiet(() => JSON.parse(readFileSync(path, "utf8")) as T);
function writeJson(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value)}\n`);
  renameSync(`${path}.tmp`, path);
}

/** Runs a program to its end: its code and output. Rejects when it cannot start: Windows blocked it. */
export type Run = (file: string, args: string[], timeoutMs: number, env?: Record<string, string>) => Promise<{ code: number | null; out: string }>;

/** A program's own folder must never be its current one: it could not be renamed. */
const cwd = process.env.SystemRoot;
/** So a data folder named from this app's current folder is named in full: the next version must find the same one. */
export function programEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return env.GREMLIN_HOME ? { ...env, GREMLIN_HOME: absolute(env.GREMLIN_HOME) } : { ...env };
}

export const runProgram: Run = (file, args, timeoutMs, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: { ...programEnv(), ...env }, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${basename(file)} did not end in ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    child.once("error", (err) => (clearTimeout(timer), reject(err)));
    child.once("close", (code) => (clearTimeout(timer), resolve({ code, out: out.trim() })));
  });

/**
 * Starts the helper, which holds on to this app's end; resolves once it said that it is ready. `ended`: it ended while the
 * app still runs, so nothing was changed.
 */
export function startHelper(helper: string, app: string, ended: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, ["setup", "update", app], { cwd, env: programEnv(), detached: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let ready = false;
    const fail = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error("the helper did not answer"));
    }, HELPER_MS);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (ready || !text.includes("ready")) return;
      ready = true;
      clearTimeout(timer);
      resolve();
    });
    child.once("error", fail);
    child.once("exit", (code) => (ready ? ended() : fail(new Error(`the helper ended with code ${code}`))));
    child.unref();
  });
}

export interface WindowsUpdateOptions {
  /** The running program, `<app>\Code Gremlin.exe`. */
  execPath: string;
  version: string;
  language(): Language;
  log(line: string): void;
  /** The helper gave up: the app did not quit. */
  abandoned(): void;
  run?: Run;
  helper?: typeof startHelper;
}

export class WindowsUpdate implements UpdateTarget {
  readonly releases = windowsReleases;
  readonly files: ReturnType<typeof setupFiles>;
  failed: FailedUpdate | null;
  private readonly app: string;
  private readonly exe: string;
  /** The app runs from the folder it was put aside to: its own place could not be had back yet. */
  private readonly aside: boolean;
  /** `install` is at work: its helper may not run yet. */
  private installing = false;

  constructor(private readonly opts: WindowsUpdateOptions) {
    const folder = dirname(opts.execPath);
    this.aside = basename(folder) === "old" && dirname(folder).endsWith(".update");
    this.app = this.aside ? dirname(folder).slice(0, -".update".length) : folder;
    this.exe = basename(opts.execPath);
    this.files = setupFiles(this.app);
    // A version that did not start is not offered again by itself. One that was not let in may be tried at once.
    this.failed = this.mine ? readJson<FailedUpdate>(this.failedFile) : null;
  }

  /** The folder for updates has the app's mark. Without it nothing there is read, changed or removed. */
  private get mine(): boolean {
    return ownsUpdateFolder(this.app);
  }

  claim(): void {
    if (!claimUpdateFolder(this.app)) throw new UpdateError("foreign_files", this.files.folder);
  }

  private get failedFile(): string {
    return join(this.files.folder, "failed-version.json");
  }

  /** What the helper left for this start, once: the update failed and this is the old version. */
  takeFailure(): UpdateFailure | null {
    const failure = this.mine ? readJson<UpdateFailure>(this.files.failure) : null;
    if (!failure) return null;
    quiet(() => rmSync(this.files.failure, { force: true }));
    if (failure.code === "not_started") this.remember({ version: failure.to, code: "not_started", detail: failure.detail });
    return failure;
  }

  private remember(failed: FailedUpdate): void {
    this.failed = failed;
    quiet(() => writeJson(this.failedFile, failed));
  }

  /**
   * Tells the helper whether this version works, when it waits for that. «Started» means: the window's page runs and got the
   * address of a working daemon. Only the first call counts.
   */
  reportStart(problem: string | null): void {
    const job = this.mine ? readJson<UpdateJob>(this.files.job) : null;
    if (job?.to !== this.opts.version || existsSync(this.files.started)) return;
    const report: StartReport = problem === null ? { version: job.to, ok: true } : { version: job.to, ok: false, detail: problem };
    this.opts.log(problem === null ? `version ${job.to} works` : `version ${job.to} does not work: ${problem}`);
    quiet(() => writeJson(this.files.started, report));
  }

  /**
   * Until the helper that started this version is done with the downloaded installer and the folders; false: it is not yet.
   * One that was cut off with the computer after the folders moved: the next sign-in to Windows finishes its work, and no
   * update installs before that.
   */
  async settled(): Promise<boolean> {
    if (!this.mine) return true;
    await this.dropAbandoned();
    for (const end = Date.now() + SETTLE_MS; existsSync(this.files.job) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 250));
    return !existsSync(this.files.job);
  }

  /** An update that was cut off before the folders moved is over: this version is in its place, and nobody works on it. */
  private async dropAbandoned(): Promise<void> {
    const { job, old, helper } = this.files;
    if (this.installing || this.aside || !existsSync(job) || existsSync(old)) return;
    try {
      // Windows does not let the file of a running program go: then the helper is at work.
      await rm(helper, { force: true });
      await rm(job, { force: true });
      this.opts.log("an update was cut off before it changed anything");
    } catch {
      // Still at work.
    }
  }

  /** At start: what an earlier update left; not while the helper of this one still works. */
  async cleanUp(): Promise<void> {
    const { helper, stage, old } = this.files;
    if (!(await this.settled()) || this.aside || !this.mine) return;
    for (const path of [helper, stage, old]) await this.remove(path).catch(() => {});
    // The version that failed is installed by now, or an older one than this.
    if (this.failed?.version === this.opts.version) {
      this.failed = null;
      await rm(this.failedFile, { force: true }).catch(() => {});
    }
  }

  cacheNames = () => [];
  cacheVersion = (name: string) => /^code-gremlin-(.+)-win-[^-]+-setup\.exe(?:\.part)?$/.exec(name)?.[1] ?? null;
  remove = async (path: string) => {
    if (!this.mine) throw new UpdateError("foreign_files", this.files.folder);
    await removeFolder(path);
  };

  async stage(setup: string, c: { archive: { size: number } }): Promise<string> {
    const { size } = await stat(setup);
    if (size !== c.archive.size) {
      await rm(setup, { force: true });
      throw new UpdateError("bad_archive", `${size} bytes, the release says ${c.archive.size}`);
    }
    return setup;
  }

  async install(setup: string, version: string, begin: () => void): Promise<void> {
    const { files, app, exe } = this;
    if (this.aside) throw new UpdateError("in_use", app);
    this.claim();
    await this.dropAbandoned();
    if (existsSync(files.job)) throw new UpdateError("install_failed", "another update is under way");
    this.installing = true;
    begin();
    const run = this.opts.run ?? runProgram;
    const blocked = (err: unknown): never => {
      const detail = err instanceof Error ? err.message : String(err);
      this.remember({ version, code: "blocked", detail });
      throw new UpdateError("blocked", detail);
    };
    try {
      const unpacked = await run(setup, ["/S", "--unpack"], UNPACK_MS, { CODE_GREMLIN_APP_DIR: app }).catch(blocked);
      if (unpacked.code !== 0) throw new UpdateError(STORAGE_CODES.has(unpacked.code!) ? "storage" : "install_failed", `the installer ended with code ${unpacked.code}`);
      const prepared = await run(daemonIn(app), ["setup", "prepare", app, exe, version], PREPARE_MS);
      if (prepared.code === SETUP.blocked) blocked(prepared.out);
      if (prepared.code === SETUP.foreign) throw new UpdateError("foreign_files", prepared.out);
      if (prepared.code !== 0) throw new UpdateError("install_failed", prepared.out);
      await copyFile(daemonIn(app), files.helper);
      for (const path of [files.started, files.failure]) await rm(path, { force: true });
      writeJson(files.job, { app, exe, from: this.opts.version, to: version, installer: setup, language: this.opts.language() } satisfies UpdateJob);
      await (this.opts.helper ?? startHelper)(files.helper, app, () => {
        this.installing = false;
        this.opts.log("the app did not quit, the update was given up");
        this.opts.abandoned();
      });
      this.opts.log(`update ${version} is ready next to the app; the helper waits for the app to quit`);
    } catch (err) {
      this.installing = false;
      for (const path of [files.job, files.stage, files.helper]) await this.remove(path).catch(() => {});
      throw asUpdateError(err, "install_failed");
    }
  }
}

/** In Electron `fs` takes an `app.asar` for a folder; `original-fs` does not. Outside of it (the tests) there is only `fs`. */
async function removeFolder(path: string): Promise<void> {
  const fs = process.versions.electron ? ((await import("original-fs")) as unknown as typeof import("node:fs")) : await import("node:fs");
  await fs.promises.rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/** Why a new version does not work, from the status its page got; null: it does, the page has a daemon to work with. */
export function startProblem(status: DaemonStatus): string | null {
  if (status.state === "ready") return null;
  if (status.state !== "failed") return status.state;
  return `${status.code}${status.detail ? `: ${status.detail}` : ""}`;
}

// The app's own updater (REL-129, docs/prd/release.md, Decisions «Обновлятор свой»): Squirrel and
// electron-updater need a signed app, this one does not.
//
//   check:    the releases of the public repository through the GitHub API (pre-releases too, drafts never),
//             the highest version above the app's own that has an archive for this Mac;
//   download: the archive into the cache, its SHA-256 checked against `SHA256SUMS` of the same release,
//             unpacked with ditto; the app inside must be this app (bundle id) at the release's version;
//   install:  a copy of the new app next to the running one, quarantine removed, two renames swap them
//             (the old one is put back if the second fails); main then stops the daemon and relaunches.
//
// The steps after the download are the system's (`UpdateTarget`): the above is macOS, Windows is updaterWindows.ts. Each
// system has releases of its own in the same repository, told apart by their tags: `vX.Y.Z` and `win-vX.Y.Z`.
//
// A dev run has no updater (index.ts). Network errors and the API limit of a timed check are quiet: the
// next check comes on schedule. Everything else a user may want to know shows in «Обновления».
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, constants, lstat, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UpdateErrorCode, UpdateInstallResult, UpdateState } from "../shared/api";

export const UPDATE_REPO = "ingebyd/codegremlin";
export const GITHUB_API = "https://api.github.com";
/**
 * Address of a stand-in for the GitHub API (the live check of REL-129 runs a local release server). Not a
 * setting: only a process started with it in its environment uses another server.
 */
export const UPDATE_API_ENV = "CODE_GREMLIN_UPDATE_API";
export const BUNDLE_ID = "dev.codegremlin.app";
export const BUNDLE_NAME = "Code Gremlin.app";
export const CHECKSUMS_NAME = "SHA256SUMS";
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Archives bigger than this are not downloaded (v0.1.0 is about 130 MB). */
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES = 64 * 1024;
const MAX_RELEASES_BYTES = 8 * 1024 * 1024;
/** Releases a page of the list has, and the most pages one check reads. */
const PAGE_SIZE = 30;
const MAX_PAGES = 10;

// ---------------------------------------------------------------- versions

export interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

/** `X.Y.Z` or `vX.Y.Z`, with an optional `-pre.release` part (semver 2, no build metadata). */
export function parseVersion(text: string): Version | null {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(text.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

/** Semver precedence: negative when `a` is lower. A version without a pre-release part is above one with it. */
export function compareVersions(a: Version, b: Version): number {
  for (const k of ["major", "minor", "patch"] as const) if (a[k] !== b[k]) return a[k] - b[k];
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export const formatVersion = (v: Version) => `${v.major}.${v.minor}.${v.patch}${v.pre.length ? `-${v.pre.join(".")}` : ""}`;

// ---------------------------------------------------------------- releases

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface Candidate {
  version: string;
  tag: string;
  archive: ReleaseAsset;
  /** Absent: the release has no `SHA256SUMS`. */
  checksums?: ReleaseAsset;
}

/** The name `scripts/release.ts` gives the archive (electron-builder `artifactName`). */
export const archiveName = (version: string, arch: string) => `code-gremlin-${version}-mac-${arch}.zip`;

function assetsOf(raw: unknown): ReleaseAsset[] {
  if (!Array.isArray(raw)) return [];
  const out: ReleaseAsset[] = [];
  for (const a of raw) {
    if (!a || typeof a !== "object") continue;
    const r = a as Record<string, unknown>;
    if (typeof r.name === "string" && typeof r.browser_download_url === "string" && typeof r.size === "number")
      out.push({ name: r.name, url: r.browser_download_url, size: r.size });
  }
  return out;
}

/** How the releases of a system are told from the other's, and what their archive is called. */
export interface ReleaseNames {
  /** The version of a release's tag; null: not a release of this system. */
  version(tag: string): Version | null;
  archiveName(version: string, arch: string): string;
}

export const macReleases: ReleaseNames = { version: (tag) => (tag.startsWith("v") ? parseVersion(tag) : null), archiveName };
export const windowsReleases: ReleaseNames = {
  version: (tag) => (/^win-v\d/.test(tag) ? parseVersion(tag.slice("win-".length)) : null),
  archiveName: (version, arch) => `code-gremlin-${version}-win-${arch}-setup.exe`,
};

/**
 * What to update to from the GitHub `releases` list: the highest version above `current` among the
 * published releases (pre-releases too, never drafts) that have an archive for `arch`. `newest` is the
 * highest published version at all, with or without an archive (to say that a newer one has none).
 */
export function pickUpdate(raw: unknown, current: string, arch: string, system: ReleaseNames = macReleases): { candidate: Candidate | null; newest: string | null } {
  const cur = parseVersion(current);
  if (!cur || !Array.isArray(raw)) return { candidate: null, newest: null };
  let best: { v: Version; c: Candidate } | null = null;
  let newest: Version | null = null;
  for (const rel of raw) {
    if (!rel || typeof rel !== "object") continue;
    const r = rel as Record<string, unknown>;
    if (r.draft !== false || typeof r.tag_name !== "string") continue;
    const v = system.version(r.tag_name);
    if (!v) continue;
    if (!newest || compareVersions(v, newest) > 0) newest = v;
    if (compareVersions(v, cur) <= 0) continue;
    const version = formatVersion(v);
    const assets = assetsOf(r.assets);
    const archive = assets.find((a) => a.name === system.archiveName(version, arch));
    if (!archive) continue;
    const checksums = assets.find((a) => a.name === CHECKSUMS_NAME);
    if (!best || compareVersions(v, best.v) > 0) best = { v, c: { version, tag: r.tag_name, archive, checksums } };
  }
  return { candidate: best?.c ?? null, newest: newest ? formatVersion(newest) : null };
}

/** `sha256sum` output: `<64 hex>  <name>` (or `*<name>` in binary mode) per line. */
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (m) out.set(m[2]!.trim(), m[1]!.toLowerCase());
  }
  return out;
}

// ---------------------------------------------------------------- errors and helpers

export class UpdateError extends Error {
  constructor(
    readonly code: UpdateErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

const QUIET: ReadonlySet<UpdateErrorCode> = new Set(["network", "rate_limited"]);

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${basename(file)} ${args[0] ?? ""}: ${String(stderr).trim() || err.message}`));
      else resolve(String(stdout));
    });
  });
}

/** Unpacks a zip the way Finder does (keeps the bundle's symlinks, modes and extended attributes). */
export async function dittoExtract(zip: string, dest: string): Promise<void> {
  await run("/usr/bin/ditto", ["-x", "-k", zip, dest]);
}
export async function dittoCopy(from: string, to: string): Promise<void> {
  await run("/usr/bin/ditto", [from, to]);
}

export interface BundleInfo {
  id: string;
  version: string;
  executable: string;
}

/** The bundle's Info.plist through plutil (it reads both XML and binary plists). */
export async function readBundleInfo(app: string): Promise<BundleInfo> {
  const plist = join(app, "Contents", "Info.plist");
  const key = (k: string) => run("/usr/bin/plutil", ["-extract", k, "raw", "-o", "-", plist]).then((s) => s.trim());
  return { id: await key("CFBundleIdentifier"), version: await key("CFBundleShortVersionString"), executable: await key("CFBundleExecutable") };
}

/**
 * Removes a folder with everything in it. Not `fs.rm`: in Electron's main `fs` treats an `app.asar` as a
 * folder, so the tree of an app bundle cannot be removed through it.
 */
export async function removeTree(path: string): Promise<void> {
  await run("/bin/rm", ["-rf", "--", path]);
}

/** Removes the quarantine flag from the bundle and everything in it; a bundle without it is fine. */
export async function removeQuarantine(app: string): Promise<void> {
  await run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", app]).catch(() => {});
}

/**
 * The `.app` the running executable belongs to (`…/Code Gremlin.app/Contents/MacOS/Code Gremlin`), or
 * null when it is not inside a bundle.
 */
export function bundleOf(execPath: string): string | null {
  const macos = dirname(execPath);
  const contents = dirname(macos);
  const app = dirname(contents);
  return basename(macos) === "MacOS" && basename(contents) === "Contents" && app.endsWith(".app") ? app : null;
}

/**
 * Whether the app at `bundle` can be replaced in place: not from a disk image, not a translocated copy
 * (macOS runs a quarantined app opened from Downloads from a read-only mount), the bundle and its folder
 * writable. Null when it can.
 */
export async function installBlocker(bundle: string): Promise<UpdateError | null> {
  if (bundle.includes("/AppTranslocation/")) return new UpdateError("translocated", bundle);
  const parent = dirname(bundle);
  try {
    await access(parent, constants.W_OK);
    await access(bundle, constants.W_OK);
    await access(join(bundle, "Contents"), constants.W_OK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (bundle.startsWith("/Volumes/")) return new UpdateError("dmg", bundle);
    return new UpdateError("not_writable", `${parent}${code ? ` (${code})` : ""}`);
  }
  return null;
}

const leftoverRe = (name: string) => new RegExp(`^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(old|new)-\\d+$`);

/**
 * Swaps the bundle at `target` for a copy of `staged`: the copy (made next to the target, so the
 * renames stay on one volume) loses its quarantine flag and is checked; then the old bundle moves aside
 * and the new one takes its place. When the second rename fails the old bundle goes back. Returns the
 * path of the old bundle, which `cleanupLeftovers` removes at the next start.
 */
export async function replaceBundle(
  staged: string,
  target: string,
  expect: { id: string; version: string },
  deps: { copy?: typeof dittoCopy; info?: typeof readBundleInfo; now?: () => number } = {},
): Promise<string> {
  const copy = deps.copy ?? dittoCopy;
  const info = deps.info ?? readBundleInfo;
  const parent = dirname(target);
  const name = basename(target);
  const fresh = join(parent, `.${name}.new-${process.pid}`);
  const old = join(parent, `.${name}.old-${(deps.now ?? Date.now)()}`);
  await removeTree(fresh);
  try {
    await copy(staged, fresh);
    await removeQuarantine(fresh);
    const got = await info(fresh);
    if (got.id !== expect.id || got.version !== expect.version) throw new UpdateError("bad_archive", `copy is ${got.id} ${got.version}`);
    const exe = await stat(join(fresh, "Contents", "MacOS", got.executable)).catch(() => null);
    if (!exe?.isFile() || (exe.mode & 0o111) === 0) throw new UpdateError("bad_archive", `no executable ${got.executable} in the copy`);
    await rename(target, old);
  } catch (err) {
    await removeTree(fresh).catch(() => {});
    throw err;
  }
  try {
    await rename(fresh, target);
  } catch (err) {
    await rename(old, target);
    await removeTree(fresh).catch(() => {});
    throw err;
  }
  return old;
}

/** Removes what an install left next to the bundle: the old bundle and an unfinished copy. */
export async function cleanupLeftovers(bundle: string): Promise<string[]> {
  const parent = dirname(bundle);
  const re = leftoverRe(basename(bundle));
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(parent);
  } catch {
    return removed;
  }
  for (const n of names) {
    if (!re.test(n)) continue;
    const path = join(parent, n);
    try {
      if (!(await lstat(path)).isDirectory()) continue;
      await removeTree(path);
      removed.push(path);
    } catch {
      // Left for the next start.
    }
  }
  return removed;
}

// ---------------------------------------------------------------- the updater

/** A version that did not start here: it is not offered again until the user asks (Windows). */
export interface FailedUpdate {
  version: string;
  code: UpdateErrorCode;
  detail?: string;
}

/** What an update means on a system, from the checked archive on. The methods throw `UpdateError`. */
export interface UpdateTarget {
  /** Before the cache folder is made or changed. Throws when it is not the app's (Windows: it is next to the app). */
  claim?(): void;
  releases: ReleaseNames;
  /** Cache entries of a version besides its archive. */
  cacheNames(version: string): string[];
  /** The version a cache entry belongs to; null: none. */
  cacheVersion(name: string): string | null;
  /** Makes the downloaded archive of `c` ready in the cache folder `dir`: the path `install` takes. */
  stage(archive: string, c: Candidate, dir: string): Promise<string>;
  /** Puts the staged version in the place of the running app. `begin`: it can be tried, the state is `installing` from here. */
  install(staged: string, version: string, begin: () => void): Promise<void>;
  remove(path: string): Promise<void>;
  /** Waits while an update that started this version still uses the cache folder (Windows: its helper ends a moment later). False: it still does. */
  settled?(): Promise<boolean>;
  failed?: FailedUpdate | null;
}

function macTarget(opts: UpdaterOptions): UpdateTarget {
  return {
    releases: macReleases,
    cacheNames: (version) => [`app-${version}`],
    cacheVersion: (name) => (/^app-(.+)$/.exec(name) ?? /^code-gremlin-(.+)-mac-[^-]+\.zip(?:\.part)?$/.exec(name))?.[1] ?? null,
    remove: removeTree,
    async stage(zip, c, dir) {
      const unpacked = join(dir, `app-${c.version}`);
      await removeTree(unpacked);
      await mkdir(unpacked);
      try {
        await (opts.extract ?? dittoExtract)(zip, unpacked);
      } catch (err) {
        // A half unpacked app (a full disk, a broken zip) is not kept.
        await removeTree(unpacked).catch(() => {});
        throw new UpdateError("bad_archive", err instanceof Error ? err.message : String(err));
      }
      const entries = (await readdir(unpacked)).filter((n) => n !== "__MACOSX" && n !== ".DS_Store");
      if (entries.length !== 1 || entries[0] !== BUNDLE_NAME) throw new UpdateError("bad_archive", `unpacked: ${entries.join(", ") || "nothing"}`);
      const app = join(unpacked, BUNDLE_NAME);
      if (!(await lstat(app)).isDirectory()) throw new UpdateError("bad_archive", `${BUNDLE_NAME} is not a folder`);
      let info: BundleInfo;
      try {
        info = await (opts.bundleInfo ?? readBundleInfo)(app);
      } catch (err) {
        throw new UpdateError("bad_archive", err instanceof Error ? err.message : String(err));
      }
      if (info.id !== BUNDLE_ID) throw new UpdateError("bad_archive", `bundle id ${info.id}`);
      if (info.version !== c.version) throw new UpdateError("version_mismatch", `${info.version}, release ${c.version}`);
      const exe = await stat(join(app, "Contents", "MacOS", info.executable)).catch(() => null);
      if (!exe?.isFile() || (exe.mode & 0o111) === 0) throw new UpdateError("bad_archive", `no executable ${info.executable}`);
      // The archive is kept: the next start finds it in the cache and only unpacks it again.
      return app;
    },
    async install(staged, version, begin) {
      const bundle = opts.bundlePath;
      if (!bundle) throw new UpdateError("not_writable", "the app does not run from a bundle");
      const blocker = await installBlocker(bundle);
      if (blocker) throw blocker;
      begin();
      const old = await replaceBundle(staged, bundle, { id: BUNDLE_ID, version }, { copy: opts.copy, info: opts.bundleInfo });
      opts.log(`update ${version} installed in ${bundle}; the old app is in ${old}`);
    },
  };
}

export interface UpdaterOptions {
  /** `app.getVersion()`. */
  currentVersion: string;
  /** `process.arch`; the releases have arm64 only. */
  arch: string;
  /** Where archives and unpacked apps go (userData/updates). */
  cacheDir: string;
  /** The running `.app`; null when the app does not run from a bundle (installing is refused). */
  bundlePath: string | null;
  fetch: FetchLike;
  log(line: string): void;
  /** GITHUB_API by default (UPDATE_API_ENV in index.ts). */
  apiBase?: string;
  repo?: string;
  extract?(zip: string, dest: string): Promise<void>;
  bundleInfo?(app: string): Promise<BundleInfo>;
  copy?(from: string, to: string): Promise<void>;
  /** The system's part; default: macOS, from the options above. */
  target?: UpdateTarget;
  now?(): number;
  intervalMs?: number;
}

interface Staged {
  version: string;
  app: string;
}

export class Updater {
  private current: UpdateState = { state: "idle" };
  private staged: Staged | null = null;
  /** Nobody else uses the cache folder (`settled`). */
  private cacheFree = true;
  private checking: Promise<UpdateState> | null = null;
  /** Set synchronously by `install`: no check starts meanwhile, a second install is refused. */
  private installing = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(s: UpdateState) => void>();
  /** The last good check's result, for `idle` after a quiet failure. */
  private lastIdle: UpdateState = { state: "idle" };
  private readonly apiBase: string;
  private readonly repo: string;
  private readonly target: UpdateTarget;

  constructor(private readonly opts: UpdaterOptions) {
    this.apiBase = (opts.apiBase ?? GITHUB_API).replace(/\/+$/, "");
    this.repo = opts.repo ?? UPDATE_REPO;
    this.target = opts.target ?? macTarget(opts);
    const failed = this.target.failed;
    if (failed) this.current = { state: "error", code: failed.code, detail: failed.detail, version: failed.version };
  }

  get state(): UpdateState {
    return this.current;
  }

  onState(listener: (s: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(s: UpdateState) {
    this.current = s;
    for (const l of this.listeners) l(s);
  }

  /** «Проверять автоматически»: on checks now and every 6 h; off stops the timer. */
  setAuto(enabled: boolean) {
    if (!enabled) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(false), this.opts.intervalMs ?? CHECK_INTERVAL_MS);
    this.timer.unref?.();
    void this.check(false);
  }

  stop() {
    this.setAuto(false);
  }

  /**
   * Checks the releases and downloads a newer version. `manual` («Проверить обновления»): a network
   * error or the API limit shows as `error`; on a timer they are only logged.
   */
  check(manual = true): Promise<UpdateState> {
    if (this.installing || this.current.state === "installing") return Promise.resolve(this.current);
    if (this.checking) return this.checking;
    const run = this.doCheck(manual).finally(() => {
      this.checking = null;
    });
    this.checking = run;
    return run;
  }

  private async doCheck(manual: boolean): Promise<UpdateState> {
    const before = this.current;
    if (before.state !== "ready") this.set({ state: "checking" });
    try {
      this.cacheFree = (await this.target.settled?.()) !== false;
      const { candidate, newest } = await this.latest();
      const checkedAt = (this.opts.now ?? Date.now)();
      if (!candidate) {
        // A newer release without an archive for this Mac says so; otherwise the app is up to date.
        const cur = parseVersion(this.opts.currentVersion);
        const nv = newest ? parseVersion(newest) : null;
        if (cur && nv && compareVersions(nv, cur) > 0) throw new UpdateError("no_archive", newest!);
        this.lastIdle = { state: "idle", checkedAt, latest: newest ?? undefined };
        if (this.staged) {
          // The release was withdrawn: the downloaded copy is not offered any more.
          this.opts.log(`update ${this.staged.version} is no longer released: dropped`);
          this.staged = null;
          await this.prune(new Set());
        }
        this.set(this.lastIdle);
        return this.current;
      }
      // Asked by the user: the version that failed gets another try.
      if (manual && this.target.failed?.version === candidate.version) this.target.failed = null;
      const failed = this.target.failed;
      if (failed?.version === candidate.version) {
        this.set({ state: "error", code: failed.code, detail: failed.detail, version: failed.version });
        return this.current;
      }
      if (this.staged?.version === candidate.version) {
        this.set({ state: "ready", version: candidate.version });
        return this.current;
      }
      this.staged = await this.download(candidate);
      // The copy of an older candidate goes only now that the new one is checked.
      await this.prune(new Set([candidate.archive.name, ...this.target.cacheNames(candidate.version)]));
      this.opts.log(`update ${candidate.version} downloaded and checked: ${this.staged.app}`);
      this.set({ state: "ready", version: candidate.version });
      return this.current;
    } catch (err) {
      const e = asUpdateError(err, "network");
      this.opts.log(`update check failed: ${e.message}`);
      if (this.staged && this.staged.version !== this.target.failed?.version) {
        // A downloaded update stays installable.
        this.set({ state: "ready", version: this.staged.version });
      } else if (!manual && QUIET.has(e.code)) {
        this.set(before.state === "checking" || before.state === "downloading" ? this.lastIdle : before);
      } else {
        this.set({ state: "error", code: e.code, detail: e.detail });
      }
      return this.current;
    }
  }

  private async get(url: string, accept: string, signalMs: number): Promise<Response> {
    let res: Response;
    try {
      res = await this.opts.fetch(url, {
        headers: { Accept: accept, "User-Agent": "Code-Gremlin-Updater", "X-GitHub-Api-Version": "2022-11-28" },
        signal: AbortSignal.timeout(signalMs),
      });
    } catch (err) {
      throw new UpdateError("network", err instanceof Error ? err.message : String(err));
    }
    if ((res.status === 403 || res.status === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || res.status === 429))
      throw new UpdateError("rate_limited", res.headers.get("x-ratelimit-reset") ?? undefined);
    if (!res.ok) throw new UpdateError("network", `${res.status} ${url}`);
    return res;
  }

  private async text(res: Response, max: number): Promise<string> {
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > max) throw new UpdateError("network", `response too big: ${len}`);
    const body = await res.text();
    if (body.length > max) throw new UpdateError("network", `response too big: ${body.length}`);
    return body;
  }

  /** The list is newest first and holds both systems' releases: the next page is read only while there was none of this one. */
  private async latest() {
    for (let page = 1; ; page++) {
      const res = await this.get(`${this.apiBase}/repos/${this.repo}/releases?per_page=${PAGE_SIZE}${page > 1 ? `&page=${page}` : ""}`, "application/vnd.github+json", 30_000);
      let raw: unknown;
      try {
        raw = JSON.parse(await this.text(res, MAX_RELEASES_BYTES));
      } catch (err) {
        if (err instanceof UpdateError) throw err;
        throw new UpdateError("network", "the release list is not JSON");
      }
      const found = pickUpdate(raw, this.opts.currentVersion, this.opts.arch, this.target.releases);
      if (found.newest !== null || !Array.isArray(raw) || raw.length < PAGE_SIZE || page === MAX_PAGES) return found;
    }
  }

  /**
   * Files of a release come from GitHub over https (the release page's `browser_download_url` redirects to
   * its asset host). A stand-in API (UPDATE_API_ENV) serves its own files.
   */
  private assertSource(url: string) {
    if (this.apiBase !== GITHUB_API) return;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new UpdateError("bad_archive", `not a URL: ${url}`);
    }
    if (u.protocol !== "https:" || !(u.hostname === "github.com" || u.hostname.endsWith(".githubusercontent.com")))
      throw new UpdateError("bad_archive", `not a GitHub download: ${u.origin}`);
  }

  private async download(c: Candidate): Promise<Staged> {
    if (!c.checksums) throw new UpdateError("no_checksums", c.tag);
    this.assertSource(c.checksums.url);
    this.assertSource(c.archive.url);
    const sums = parseChecksums(await this.text(await this.get(c.checksums.url, "application/octet-stream", 60_000), MAX_CHECKSUMS_BYTES));
    const expected = sums.get(c.archive.name);
    if (!expected) throw new UpdateError("no_checksums", `${c.archive.name} is not in ${CHECKSUMS_NAME}`);
    if (c.archive.size > MAX_ARCHIVE_BYTES) throw new UpdateError("bad_archive", `${c.archive.size} bytes`);

    const dir = this.opts.cacheDir;
    this.target.claim?.();
    await mkdir(dir, { recursive: true });
    // Only this version's files stay in the cache, and those of a downloaded update until this one is checked.
    const keep = new Set([c.archive.name, ...this.target.cacheNames(c.version)]);
    if (this.staged) for (const n of this.cacheNames(this.staged.version)) keep.add(n);
    if (this.cacheFree) for (const n of await readdir(dir).catch(() => [] as string[])) if (!keep.has(n)) await this.target.remove(join(dir, n));

    const zip = join(dir, c.archive.name);
    if ((await sha256File(zip).catch(() => null)) !== expected) {
      await rm(zip, { force: true });
      await this.fetchArchive(c, zip, expected);
    } else this.opts.log(`update ${c.version}: archive already in the cache`);

    return { version: c.version, app: await this.target.stage(zip, c, dir) };
  }

  private async fetchArchive(c: Candidate, zip: string, expected: string) {
    const res = await this.get(c.archive.url, "application/octet-stream", 30 * 60_000);
    if (!res.body) throw new UpdateError("network", "empty response");
    const total = c.archive.size;
    let received = 0;
    let lastSent = 0;
    const hash = createHash("sha256");
    this.set({ state: "downloading", version: c.version, received: 0, total });
    const meter = new Transform({
      transform: (chunk: Buffer, _enc, done) => {
        received += chunk.length;
        if (received > MAX_ARCHIVE_BYTES || (total > 0 && received > total)) return done(new UpdateError("bad_archive", `more than ${total} bytes`));
        hash.update(chunk);
        const now = Date.now();
        if (now - lastSent > 250) {
          lastSent = now;
          this.set({ state: "downloading", version: c.version, received, total });
        }
        done(null, chunk);
      },
    });
    const part = `${zip}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>), meter, createWriteStream(part));
    } catch (err) {
      await rm(part, { force: true });
      throw asUpdateError(err, "network");
    }
    const got = hash.digest("hex");
    if (got !== expected) {
      await rm(part, { force: true });
      throw new UpdateError("checksum_mismatch", `${c.archive.name}: ${got}, expected ${expected}`);
    }
    await rename(part, zip);
  }

  /**
   * Replaces the running app with the downloaded one. On success the caller stops the daemon and
   * relaunches; on failure the old app is untouched and the state says why.
   */
  async install(version?: string): Promise<UpdateInstallResult> {
    if (this.installing || !this.staged) return { ok: false, code: "install_failed", detail: "no downloaded update" };
    // Reserved before the first await: no check starts and no second install runs until this one ends.
    this.installing = true;
    const result = await this.installStaged(version).catch((err: unknown) => ({ ok: false as const, code: "install_failed" as const, detail: String(err) }));
    // On success the app restarts; it stays reserved.
    if (!result.ok) this.installing = false;
    return result;
  }

  private async installStaged(version: string | undefined): Promise<UpdateInstallResult> {
    // A check that was running finishes first (it may have replaced the download).
    if (this.checking) await this.checking;
    const staged = this.staged;
    if (!staged) return { ok: false, code: "install_failed", detail: "no downloaded update" };
    // The badge named a version: another one downloaded meanwhile is not installed without its own click.
    if (version !== undefined && staged.version !== version) return { ok: false, code: "install_failed", detail: `${version} was replaced by ${staged.version}` };
    const fail = (e: UpdateError): UpdateInstallResult => {
      this.opts.log(`update install failed: ${e.message}`);
      this.set({ state: "error", code: e.code, detail: e.detail, version: staged.version });
      return { ok: false, code: e.code, detail: e.detail };
    };
    try {
      await this.target.install(staged.app, staged.version, () => this.set({ state: "installing", version: staged.version }));
      return { ok: true };
    } catch (err) {
      return fail(asUpdateError(err, "install_failed"));
    }
  }

  /** The app did not quit for an update that was ready to go in (Windows): it can be asked for again. */
  notInstalled(): void {
    if (!this.installing) return;
    this.installing = false;
    this.set(this.staged ? { state: "ready", version: this.staged.version } : this.lastIdle);
  }

  /** The cache entries of a version: its archive (and a partial download) and its unpacked app. */
  private cacheNames(version: string): string[] {
    const zip = this.target.releases.archiveName(version, this.opts.arch);
    return [zip, `${zip}.part`, ...this.target.cacheNames(version)];
  }

  /** Removes everything in the cache but `keep`. */
  private async prune(keep: ReadonlySet<string>) {
    if (!this.cacheFree) return;
    for (const n of await readdir(this.opts.cacheDir).catch(() => [] as string[])) if (!keep.has(n)) await this.target.remove(join(this.opts.cacheDir, n)).catch(() => {});
  }

  /**
   * At start: the cache of this version or an older one is not needed (an update put it in place); a newer
   * one is kept for the check to reuse.
   */
  async pruneInstalled(): Promise<void> {
    if ((await this.target.settled?.()) === false) return;
    const cur = parseVersion(this.opts.currentVersion);
    if (!cur) return;
    for (const n of await readdir(this.opts.cacheDir).catch(() => [] as string[])) {
      const name = this.target.cacheVersion(n);
      const v = name === null ? null : parseVersion(name);
      if (!v || compareVersions(v, cur) <= 0) {
        await this.target.remove(join(this.opts.cacheDir, n)).then(() => this.opts.log(`removed ${n} from the update cache`), () => {});
      }
    }
  }
}

/** Local file errors (a full disk, no rights): `storage`, which the user can act on, never a quiet `network`. */
const STORAGE_ERRNO = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EIO", "EMFILE", "ENFILE", "ENOTDIR", "EISDIR"]);

export function asUpdateError(err: unknown, fallback: UpdateErrorCode): UpdateError {
  if (err instanceof UpdateError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && STORAGE_ERRNO.has(code)) return new UpdateError("storage", message);
  return new UpdateError(fallback, message);
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

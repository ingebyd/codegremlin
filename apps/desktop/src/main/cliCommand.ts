// «Командная строка» of the settings (CLI-237): installs or removes the `gremlin` command in `~/.local/bin` (no sudo).
// The command is a small POSIX shell wrapper that runs the packaged daemon's CLI (CLI-234):
// `<app>/Contents/Resources/daemon/code-gremlin-daemon cli "$@"`.
//
// How the wrapper finds the app, in order:
//   1. the bundle it was installed from (written into the wrapper): exact, instant, no Spotlight needed, and the app's
//      own updates replace the bundle in place (updater.ts), so this path survives updates;
//   2. the app by its bundle id through Spotlight (`mdfind kMDItemCFBundleIdentifier == ...`), for an app that was
//      moved or renamed inside `/Applications` or `~/Applications`;
//   3. `/Applications/Code Gremlin.app` and `~/Applications/Code Gremlin.app`, for a machine with Spotlight off.
// A fallback candidate (2 and 3) is trusted only in those two folders: a bundle with our id anywhere else (unpacked in
// Downloads, on a disk image) is never run. When the installing app was signed with a Team ID (release builds,
// Developer ID), the wrapper also requires the candidate to pass `codesign --verify` against that Team ID, which checks
// the signature and the bundle's seal (the daemon inside it); an ad-hoc or unsigned install keeps the folder rule only.
// The Team ID is read from the running app's own signature at install time, never written into the repository.
// The installed path goes first on purpose: Spotlight may list several copies and picking one by id alone is a guess.
// The app also rewrites its own wrapper when it starts (`CliCommand.refresh`): after an update (new version) or after a
// move (the recorded bundle is gone), so step 2 only covers the time between a move and the next start of the app.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, link, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CliCommandResult, CliCommandState } from "../shared/api";

/** The command's name. */
export const CLI_NAME = "gremlin";
/** The bundle id of the app (electron-builder.yml `appId`). */
export const BUNDLE_ID = "dev.codegremlin.app";
/** The daemon inside a bundle (daemon.ts `daemonLaunch`). */
export const DAEMON_IN_BUNDLE = "Contents/Resources/daemon/code-gremlin-daemon";
/** A line only our wrapper has: the app removes or overwrites a `gremlin` only when it carries it. */
export const WRAPPER_MARK = "# code-gremlin-cli-wrapper: 1";
/** The line the settings show for zsh when `~/.local/bin` is not on PATH. */
export const ZSH_PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

/** `~/.local/bin`. */
export const cliBinDir = (home: string): string => join(home, ".local", "bin");

/** A string as one shell word in single quotes. */
function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** The wrapper's text for the bundle at `appPath` of version `version`. */
export function wrapperScript(appPath: string, version: string, teamId: string | null = null): string {
  const team = teamId !== null && TEAM_ID.test(teamId) ? teamId : "";
  return `#!/bin/sh
# gremlin: the Code Gremlin command line. Installed by Code Gremlin (Settings > Command line); remove it there.
${WRAPPER_MARK}
# version: ${version.replace(/[\r\n]/g, " ")}
# Finds the app: the bundle it was installed from, else the app by its bundle id (Spotlight), else the usual folders.
app=${shellQuote(appPath)}
bundle_id=${shellQuote(BUNDLE_ID)}
daemon=${shellQuote(DAEMON_IN_BUNDLE)}
team_id=${shellQuote(team)}
# A fallback candidate: a bundle right in /Applications or ~/Applications with the daemon, signed by the same team
# when the installing app was signed.
trusted() {
  case $1 in
    */../* | */./*) return 1 ;;
    /Applications/*/* | "$HOME"/Applications/*/*) return 1 ;;
    /Applications/*.app | "$HOME"/Applications/*.app) ;;
    *) return 1 ;;
  esac
  [ -L "$1" ] && return 1
  [ -x "$1/$daemon" ] || return 1
  [ -z "$team_id" ] && return 0
  /usr/bin/codesign --verify -R="anchor apple generic and certificate leaf[subject.OU] = \\"$team_id\\"" "$1" >/dev/null 2>&1
}
find_app() {
  { /usr/bin/mdfind "kMDItemCFBundleIdentifier == '$bundle_id'" 2>/dev/null
    printf '%s\\n' "/Applications/Code Gremlin.app" "$HOME/Applications/Code Gremlin.app"
  } | while IFS= read -r candidate; do
    if trusted "$candidate"; then
      printf '%s\\n' "$candidate"
      break
    fi
  done
}
if [ ! -x "$app/$daemon" ]; then
  installed=$app
  app=$(find_app)
  if [ -z "$app" ]; then
    echo "gremlin: Code Gremlin.app is not found (it was installed from $installed). Open the app and install the command again in Settings > Command line." >&2
    exit 5
  fi
fi
exec "$app/$daemon" cli "$@"
`;
}

/** An Apple Team ID: ten capitals and digits. */
const TEAM_ID = /^[A-Z0-9]{10}$/;

/**
 * The Team ID of a signed bundle (`codesign -dv`); null only for a build codesign says is ad-hoc or unsigned. Anything
 * inconclusive (codesign missing, timed out, an unreadable signature) rejects: a wrapper must not lose its team check
 * because the lookup failed.
 */
export function bundleTeamId(bundle: string, codesign = "/usr/bin/codesign"): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(codesign, ["-dv", bundle], { timeout: 10000, encoding: "utf8" }, (err, stdout, stderr) => {
      const text = `${stdout ?? ""}\n${stderr ?? ""}`;
      const id = /^TeamIdentifier=(.*)$/m.exec(text)?.[1]?.trim() ?? "";
      if (TEAM_ID.test(id)) resolve(id);
      else if (id === "not set" || /code object is not signed at all/.test(text)) resolve(null);
      else reject(new Error(`cannot read the app's signature: ${(err?.message ?? text).trim()}`));
    });
  });
}

/** What an installed wrapper records: the bundle and the version. Null for a file that is not our wrapper. */
export function parseWrapper(text: string): { appPath: string; version: string } | null {
  if (!text.split("\n").includes(WRAPPER_MARK)) return null;
  const version = /^# version: (.*)$/m.exec(text)?.[1] ?? "";
  const quoted = /^app=('(?:[^']|'\\'')*')$/m.exec(text)?.[1];
  if (!quoted) return null;
  const appPath = quoted.slice(1, -1).replaceAll(`'\\''`, "'");
  return { appPath, version };
}

/**
 * The most a wrapper of ours can be (its text is about 3 KiB with a long bundle path). A bigger file at that path is
 * someone else's, and the app does not read it on start (REL-240).
 */
export const MAX_WRAPPER_BYTES = 64 * 1024;

/**
 * The text of the regular file at `path` when it is at most `max` bytes, else null; reads no more than `max` + 1 bytes
 * whatever the file does meanwhile. Opened without blocking, so a FIFO put there after the `lstat` cannot hang the app.
 */
export async function readSmallFile(path: string, max: number): Promise<string | null> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(max + 1);
    let len = 0;
    while (len < buf.length) {
      const { bytesRead } = await fh.read(buf, len, buf.length - len, len);
      if (bytesRead === 0) break;
      len += bytesRead;
    }
    return len > max ? null : buf.subarray(0, len).toString("utf8");
  } finally {
    await fh.close();
  }
}

/** Whether `dir` is one of the folders of a PATH string (a trailing slash does not matter). */
export function pathHas(path: string, dir: string): boolean {
  // A literal `~` or `$HOME` (quoted in an rc file) is not expanded: zsh does not expand it either when it looks a
  // command up, so such an entry does not find the wrapper.
  const norm = (p: string) => p.replace(/\/+$/, "");
  return path.split(":").some((p) => p !== "" && norm(p) === norm(dir));
}

/** A bundle macOS runs from a disk image or a translocated copy: its path is gone once the image is ejected. */
export function transientBundle(appPath: string): boolean {
  return appPath.startsWith("/Volumes/") || appPath.includes("/AppTranslocation/");
}

const isExecutable = async (p: string) => {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The PATH of the user's login shell, marked so the output of their rc files does not mix in; null when it fails. */
export function loginShellPath(shell: string, timeoutMs = 5000): Promise<string | null> {
  const MARK = "__GREMLIN_PATH__";
  return new Promise((resolve) => {
    execFile(
      shell,
      ["-ilc", `printf '\\n${MARK}%s${MARK}\\n' "$PATH"`],
      { timeout: timeoutMs, encoding: "utf8", env: { ...process.env, TERM: "dumb" } },
      (_err, stdout) => {
        const m = new RegExp(`${MARK}(.*)${MARK}`).exec(stdout ?? "");
        resolve(m ? m[1]! : null);
      },
    );
  });
}

export interface CliCommandDeps {
  /** The user's home folder. */
  home: string;
  /** False on a system that has no such command yet (Windows, WIN-249): the section is off. Default true. */
  supported?: boolean;
  /** The running app's bundle; null in a dev run (the section is off there). */
  bundle: string | null;
  /** The running app's version. */
  version: string;
  /** The PATH of the user's shell (not the app's own, which Finder starts with a short one); null: unknown. */
  shellPath(): Promise<string | null>;
  /** The Team ID of the running app's signature (`bundleTeamId`); null when it has none. */
  teamId(): Promise<string | null>;
}

/** Install, remove and state of the `gremlin` command. */
export class CliCommand {
  constructor(private readonly deps: CliCommandDeps) {}

  get target(): string {
    return join(cliBinDir(this.deps.home), CLI_NAME);
  }

  /** What is at `~/.local/bin/gremlin` now. */
  async state(): Promise<CliCommandState> {
    const { bundle, home } = this.deps;
    if (this.deps.supported === false) return { state: "disabled", reason: "system" };
    if (!bundle) return { state: "disabled", reason: "dev" };
    if (transientBundle(bundle)) return { state: "disabled", reason: "transient" };
    const binDir = cliBinDir(home);
    const shellPath = await this.deps.shellPath();
    const onPath = shellPath === null ? null : pathHas(shellPath, binDir);
    const base = { path: this.target, binDir, onPath, pathLine: ZSH_PATH_LINE };
    const found = await this.readTarget();
    if (found === "absent") return { state: "absent", ...base };
    if (found === null) return { state: "foreign", ...base };
    return { state: "installed", ...base, version: found.version, appPath: found.appPath, current: found.appPath === bundle && found.version === this.deps.version };
  }

  /** Writes the wrapper for this app; refuses to overwrite a `gremlin` that is not ours. */
  async install(): Promise<CliCommandResult> {
    const { bundle } = this.deps;
    if (this.deps.supported === false) return { ok: false, code: "system" };
    if (!bundle) return { ok: false, code: "dev" };
    if (transientBundle(bundle)) return { ok: false, code: "transient" };
    let found: Awaited<ReturnType<CliCommand["readTarget"]>>;
    try {
      found = await this.readTarget();
    } catch (e) {
      return { ok: false, code: "write_failed", detail: String(e) };
    }
    if (found === null) return { ok: false, code: "foreign" };
    try {
      await this.write(bundle, found === "absent");
    } catch (e) {
      // Another file appeared there since it was read as absent.
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return { ok: false, code: "foreign" };
      return { ok: false, code: "write_failed", detail: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true };
  }

  /** Removes our wrapper; a `gremlin` that is not ours stays. */
  async remove(): Promise<CliCommandResult> {
    if (this.deps.supported === false) return { ok: false, code: "system" };
    let found: Awaited<ReturnType<CliCommand["readTarget"]>>;
    try {
      found = await this.readTarget();
    } catch (e) {
      return { ok: false, code: "remove_failed", detail: String(e) };
    }
    if (found === "absent") return { ok: true };
    if (found === null) return { ok: false, code: "foreign" };
    try {
      await rm(this.target, { force: true });
    } catch (e) {
      return { ok: false, code: "remove_failed", detail: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true };
  }

  /**
   * On the app's start: rewrites an installed wrapper of this bundle when the version changed (an update), or of a
   * bundle that is gone (the app was moved). A wrapper of another copy that still exists is left to that copy.
   * Returns whether it rewrote.
   */
  async refresh(): Promise<boolean> {
    const { bundle, version } = this.deps;
    if (!bundle || transientBundle(bundle)) return false;
    const found = await this.readTarget().catch(() => null);
    if (found === null || found === "absent") return false;
    const same = found.appPath === bundle;
    if (same && found.version === version) return false;
    if (!same && (await isExecutable(join(found.appPath, DAEMON_IN_BUNDLE)))) return false;
    await this.write(bundle);
    return true;
  }

  /** Our wrapper's record, `absent`, or null for another file (or a link, a folder) at that path. */
  private async readTarget(): Promise<{ appPath: string; version: string } | "absent" | null> {
    let st;
    try {
      st = await lstat(this.target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw e;
    }
    if (!st.isFile() || st.size > MAX_WRAPPER_BYTES) return null;
    const text = await readSmallFile(this.target, MAX_WRAPPER_BYTES);
    return text === null ? null : parseWrapper(text);
  }

  /**
   * Writes the wrapper next to the target, then moves it into place: a half-written command never runs. `noClobber`
   * (the target was absent): a hard link, which fails with EEXIST when another file appeared there meanwhile.
   * Otherwise the target is read again right before the rename (after the slow signature lookup): when it is no longer
   * our wrapper, the write fails with EEXIST and leaves it alone.
   */
  private async write(bundle: string, noClobber = false): Promise<void> {
    const team = await this.deps.teamId();
    const dir = cliBinDir(this.deps.home);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${CLI_NAME}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(tmp, wrapperScript(bundle, this.deps.version, team), { mode: 0o755 });
      await chmod(tmp, 0o755);
      const now = noClobber ? "absent" : await this.readTarget();
      if (now === null) throw Object.assign(new Error(`${this.target} changed while installing`), { code: "EEXIST" });
      if (now === "absent") {
        noClobber = true;
        await link(tmp, this.target);
      } else await rename(tmp, this.target);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    if (noClobber) await rm(tmp, { force: true });
  }
}

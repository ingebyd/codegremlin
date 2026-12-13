// @vitest-environment node
// CLI-237: the `gremlin` command of «Командная строка»: install, remove, the PATH note, the wrapper's text and what it
// runs, the dev-disabled state, the refresh on the app's start. Everything under a temporary HOME; the wrapper runs
// with a fake app whose "daemon" only prints its arguments.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { BUNDLE_ID, bundleTeamId, CliCommand, DAEMON_IN_BUNDLE, MAX_WRAPPER_BYTES, readSmallFile, WRAPPER_MARK, ZSH_PATH_LINE, loginShellPath, parseWrapper, pathHas, transientBundle, wrapperScript, type CliCommandDeps } from "./cliCommand";

let root: string;
let home: string;
let apps: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "cli237-")));
  home = join(root, "home");
  apps = join(root, "apps");
  await mkdir(home, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fake bundle whose daemon prints `daemon:<app>` and each argument on its own line. */
async function fakeApp(name: string): Promise<string> {
  const app = join(apps, name);
  const daemon = join(app, DAEMON_IN_BUNDLE);
  await mkdir(join(daemon, ".."), { recursive: true });
  await writeFile(daemon, `#!/bin/sh\nprintf 'daemon:%s\\n' ${JSON.stringify(app)}\nfor a in "$@"; do printf '[%s]\\n' "$a"; done\n`, { mode: 0o755 });
  return app;
}

const make = (over: Partial<CliCommandDeps> = {}) =>
  new CliCommand({ home, bundle: "/Applications/Code Gremlin.app", version: "0.10.3", shellPath: async () => `/usr/bin:${home}/.local/bin`, teamId: async () => null, ...over });
const target = () => join(home, ".local", "bin", "gremlin");

function sh(file: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("/bin/sh", [file, ...args], { env, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

describe("CLI-237: install and remove", () => {
  test("install writes an executable wrapper into ~/.local/bin (made if missing), state is installed", async () => {
    const cli = make();
    expect(await cli.state()).toMatchObject({ state: "absent", path: target(), binDir: join(home, ".local", "bin"), onPath: true });
    expect(await cli.install()).toEqual({ ok: true });
    const st = await stat(target());
    expect(st.mode & 0o777).toBe(0o755);
    expect(await readFile(target(), "utf8")).toBe(wrapperScript("/Applications/Code Gremlin.app", "0.10.3"));
    expect(await cli.state()).toEqual({
      state: "installed",
      path: target(),
      binDir: join(home, ".local", "bin"),
      onPath: true,
      pathLine: ZSH_PATH_LINE,
      version: "0.10.3",
      appPath: "/Applications/Code Gremlin.app",
      current: true,
    });
    // Reinstalling over our own wrapper is fine; no temp file stays behind.
    expect(await cli.install()).toEqual({ ok: true });
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(home, ".local", "bin"))).toEqual(["gremlin"]);
  });

  test("remove deletes our wrapper; removing when absent is fine", async () => {
    const cli = make();
    await cli.install();
    expect(await cli.remove()).toEqual({ ok: true });
    expect(existsSync(target())).toBe(false);
    expect(await cli.state()).toMatchObject({ state: "absent" });
    expect(await cli.remove()).toEqual({ ok: true });
  });

  test("a gremlin that is not ours (a file, a link) is neither overwritten nor removed", async () => {
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(target(), "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const cli = make();
    expect(await cli.state()).toMatchObject({ state: "foreign", path: target() });
    expect(await cli.install()).toEqual({ ok: false, code: "foreign" });
    expect(await cli.remove()).toEqual({ ok: false, code: "foreign" });
    expect(await readFile(target(), "utf8")).toBe("#!/bin/sh\necho mine\n");

    await rm(target());
    await writeFile(join(root, "real"), wrapperScript("/x.app", "1"));
    await symlink(join(root, "real"), target());
    expect(await cli.state()).toMatchObject({ state: "foreign" });
    expect(await cli.install()).toEqual({ ok: false, code: "foreign" });
    expect((await lstat(target())).isSymbolicLink()).toBe(true);
  });

  test("a gremlin made by someone else while installing (it was absent) is kept: no clobber, «foreign»", async () => {
    // teamId() runs between the check and the move into place: the other file appears there.
    const cli = make({
      teamId: async () => {
        await mkdir(join(home, ".local", "bin"), { recursive: true });
        await writeFile(target(), "theirs");
        return null;
      },
    });
    expect(await cli.install()).toEqual({ ok: false, code: "foreign" });
    expect(await readFile(target(), "utf8")).toBe("theirs");
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(home, ".local", "bin"))).toEqual(["gremlin"]);
  });

  test("our wrapper replaced by someone else while reinstalling: the replacement is kept, «foreign»", async () => {
    await make().install();
    const cli = make({
      teamId: async () => {
        await rm(target());
        await symlink("/bin/echo", target());
        return null;
      },
    });
    expect(await cli.install()).toEqual({ ok: false, code: "foreign" });
    expect((await lstat(target())).isSymbolicLink()).toBe(true);
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(home, ".local", "bin"))).toEqual(["gremlin"]);
  });

  test("a write that fails is reported, not thrown", async () => {
    // ~/.local is a file: the folder cannot be made.
    await writeFile(join(home, ".local"), "");
    const r = await make().install();
    expect(r).toMatchObject({ ok: false, code: "write_failed" });
  });
});

describe("CLI-237: dev and transient runs", () => {
  test("a dev run (no bundle): the section is off and nothing is written", async () => {
    const cli = make({ bundle: null });
    expect(await cli.state()).toEqual({ state: "disabled", reason: "dev" });
    expect(await cli.install()).toEqual({ ok: false, code: "dev" });
    expect(existsSync(join(home, ".local"))).toBe(false);
    expect(await cli.refresh()).toBe(false);
  });

  test("an app run from a disk image or translocated: off, its path would not last", async () => {
    expect(transientBundle("/Volumes/Code Gremlin/Code Gremlin.app")).toBe(true);
    expect(transientBundle("/private/var/folders/x/AppTranslocation/ABC/d/Code Gremlin.app")).toBe(true);
    expect(transientBundle("/Applications/Code Gremlin.app")).toBe(false);
    const cli = make({ bundle: "/Volumes/Code Gremlin/Code Gremlin.app" });
    expect(await cli.state()).toEqual({ state: "disabled", reason: "transient" });
    expect(await cli.install()).toEqual({ ok: false, code: "transient" });
  });
});

describe("CLI-237: the PATH note", () => {
  test("pathHas: exact or with a trailing slash; a literal ~ or $HOME does not count (zsh does not expand it); not a prefix", () => {
    const dir = "/Users/u/.local/bin";
    expect(pathHas("/usr/bin:/Users/u/.local/bin", dir)).toBe(true);
    expect(pathHas("/Users/u/.local/bin/:/usr/bin", dir)).toBe(true);
    expect(pathHas("~/.local/bin:/usr/bin", dir)).toBe(false);
    expect(pathHas("$HOME/.local/bin", dir)).toBe(false);
    expect(pathHas("/usr/bin:/Users/u/.local/bin2:/Users/u/.local", dir)).toBe(false);
    expect(pathHas("", dir)).toBe(false);
  });

  test("state says whether ~/.local/bin is on the shell's PATH, null when unknown, with the zsh line", async () => {
    expect(await make({ shellPath: async () => "/usr/bin:/bin" }).state()).toMatchObject({ state: "absent", onPath: false, pathLine: 'export PATH="$HOME/.local/bin:$PATH"' });
    expect(await make({ shellPath: async () => "~/.local/bin:/usr/bin" }).state()).toMatchObject({ onPath: false });
    expect(await make({ shellPath: async () => null }).state()).toMatchObject({ onPath: null });
    expect(await make().state()).toMatchObject({ onPath: true });
  });

  test("loginShellPath reads the PATH a login shell sets, past the noise of rc files", async () => {
    const shell = join(root, "fake-shell");
    await writeFile(shell, `#!/bin/sh\necho "welcome from rc"\nPATH=/opt/a:/opt/b\nexport PATH\nshift\neval "$1"\n`, { mode: 0o755 });
    expect(await loginShellPath(shell)).toBe("/opt/a:/opt/b");
    expect(await loginShellPath(join(root, "missing-shell"))).toBe(null);
  });
});

describe("CLI-237: the wrapper", () => {
  test("its text: sh, our mark, the version, the quoted bundle, the bundle id, exec of `cli \"$@\"`", () => {
    const text = wrapperScript("/Users/o'neil/Apps/Code Gremlin.app", "0.10.3");
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(text).toContain(`\n${WRAPPER_MARK}\n`);
    expect(text).toContain("\n# version: 0.10.3\n");
    expect(text).toContain(`\napp='/Users/o'\\''neil/Apps/Code Gremlin.app'\n`);
    expect(text).toContain(`bundle_id='${BUNDLE_ID}'`);
    expect(text).toContain(`daemon='${DAEMON_IN_BUNDLE}'`);
    expect(text).toContain("\nteam_id=''\n");
    expect(text).toContain(`mdfind "kMDItemCFBundleIdentifier == '$bundle_id'"`);
    expect(text.trimEnd().endsWith(`exec "$app/$daemon" cli "$@"`)).toBe(true);
    expect(parseWrapper(text)).toEqual({ appPath: "/Users/o'neil/Apps/Code Gremlin.app", version: "0.10.3" });
    expect(parseWrapper("#!/bin/sh\necho hi\n")).toBe(null);
    // A Team ID is written only in its own shape; anything else means no team check.
    expect(wrapperScript("/a.app", "1", "ABCDE12345")).toContain("\nteam_id='ABCDE12345'\n");
    expect(wrapperScript("/a.app", "1", "x'; rm -rf ~")).toContain("\nteam_id=''\n");
  });

  test("install records the running app's Team ID", async () => {
    await make({ teamId: async () => "ABCDE12345" }).install();
    expect(await readFile(target(), "utf8")).toContain("\nteam_id='ABCDE12345'\n");
  });

  test("bundleTeamId: the Team ID, null for ad-hoc or unsigned, a rejection when codesign cannot tell", async () => {
    const fake = join(root, "codesign");
    await writeFile(
      fake,
      `#!/bin/sh\ncase "$2" in\n  *Signed.app) echo "TeamIdentifier=ABCDE12345" >&2 ;;\n  *Adhoc.app) echo "TeamIdentifier=not set" >&2 ;;\n  *Unsigned.app) echo "$2: code object is not signed at all" >&2; exit 1 ;;\n  *) echo "$2: invalid signature" >&2; exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    expect(await bundleTeamId("/x/Signed.app", fake)).toBe("ABCDE12345");
    expect(await bundleTeamId("/x/Adhoc.app", fake)).toBe(null);
    expect(await bundleTeamId("/x/Unsigned.app", fake)).toBe(null);
    await expect(bundleTeamId("/x/Broken.app", fake)).rejects.toThrow("cannot read the app's signature");
    await expect(bundleTeamId("/x/Signed.app", join(root, "missing"))).rejects.toThrow("cannot read the app's signature");
  });

  test("a failed signature lookup: install fails, refresh keeps the existing wrapper", async () => {
    const lookupFails = async () => {
      throw new Error("cannot read the app's signature: timed out");
    };
    expect(await make({ teamId: lookupFails }).install()).toEqual({ ok: false, code: "write_failed", detail: "cannot read the app's signature: timed out" });
    expect(existsSync(target())).toBe(false);
    await make({ version: "0.10.2", teamId: async () => "ABCDE12345" }).install();
    const before = await readFile(target(), "utf8");
    await expect(make({ teamId: lookupFails }).refresh()).rejects.toThrow("timed out");
    expect(await readFile(target(), "utf8")).toBe(before);
  });

  test("it passes the arguments as they are to the daemon of the installed bundle", async () => {
    const app = await fakeApp("Code Gremlin.app");
    await make({ bundle: app }).install();
    const r = await sh(target(), ["help", "agents", "two words", "$HOME"], { PATH: "/usr/bin:/bin", HOME: home });
    expect(r).toEqual({ code: 0, stdout: `daemon:${app}\n[cli]\n[help]\n[agents]\n[two words]\n[$HOME]\n`, stderr: "" });
  });

  /**
   * The wrapper without its `/Applications` fallback: the real app may be installed on this Mac, and a test must never
   * run it. `~/Applications` stays (HOME is the temporary one). `codesign` points at `fakeCodesign` when given.
   */
  async function sandboxed(fakeCodesign?: string): Promise<string> {
    let text = await readFile(target(), "utf8");
    const system = `"/Applications/Code Gremlin.app" `;
    expect(text).toContain(system);
    text = text.replace(system, "");
    // Spotlight is called by its absolute path: the test's fake comes from PATH.
    expect(text).toContain("/usr/bin/mdfind ");
    text = text.replace("/usr/bin/mdfind ", "mdfind ");
    if (fakeCodesign) {
      expect(text).toContain("/usr/bin/codesign --verify");
      text = text.replace("/usr/bin/codesign --verify", `${fakeCodesign} --verify`);
    }
    await writeFile(target(), text);
    return target();
  }
  /** A fake mdfind that answers only the bundle id query, with these paths. */
  async function mdfind(...paths: string[]): Promise<string> {
    const bin = join(root, "fakebin");
    await mkdir(bin, { recursive: true });
    const lines = paths.map((p) => `echo ${JSON.stringify(p)}`).join("\n");
    await writeFile(join(bin, "mdfind"), `#!/bin/sh\n[ "$1" = "kMDItemCFBundleIdentifier == '${BUNDLE_ID}'" ] || exit 1\n${lines}\nexit 0\n`, { mode: 0o755 });
    return bin;
  }

  test("the installed bundle is gone: Spotlight finds the renamed app in ~/Applications, skipping copies elsewhere", async () => {
    const downloads = await fakeApp("Downloads Copy.app");
    const nested = join(home, "Applications", "Sub", "Nested.app");
    await mkdir(join(nested, DAEMON_IN_BUNDLE, ".."), { recursive: true });
    await writeFile(join(nested, DAEMON_IN_BUNDLE), "#!/bin/sh\necho nested\n", { mode: 0o755 });
    await make({ bundle: join(apps, "Gone.app") }).install();
    apps = join(home, "Applications");
    const renamed = await fakeApp("Renamed Gremlin.app");
    const bin = await mdfind("/Volumes/Code Gremlin/Code Gremlin.app", downloads, nested, `${home}/Applications/../x/Evil.app`, renamed);
    const r = await sh(await sandboxed(), ["--version"], { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    expect(r).toEqual({ code: 0, stdout: `daemon:${renamed}\n[cli]\n[--version]\n`, stderr: "" });
  });

  test("a bundle with our id outside the two folders is never run, whatever Spotlight says", async () => {
    const downloads = await fakeApp("Code Gremlin.app");
    await make({ bundle: join(apps, "Gone.app") }).install();
    const bin = await mdfind(downloads);
    const r = await sh(await sandboxed(), ["--version"], { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    expect(r.code).toBe(5);
    expect(r.stdout).toBe("");
  });

  test("a link in ~/Applications to a bundle elsewhere is not trusted", async () => {
    const downloads = await fakeApp("Code Gremlin.app");
    await make({ bundle: join(apps, "Gone.app") }).install();
    await mkdir(join(home, "Applications"), { recursive: true });
    const link = join(home, "Applications", "Code Gremlin.app");
    await symlink(downloads, link);
    const bin = await mdfind(link);
    const r = await sh(await sandboxed(), ["--version"], { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    expect(r.code).toBe(5);
    expect(r.stdout).toBe("");
  });

  test("a signed install: a fallback candidate must pass codesign against the same Team ID", async () => {
    await make({ bundle: join(apps, "Gone.app"), teamId: async () => "ABCDE12345" }).install();
    apps = join(home, "Applications");
    const forged = await fakeApp("Forged.app");
    const genuine = await fakeApp("Genuine.app");
    // A fake codesign: only Genuine.app satisfies the requirement, and only for the recorded team.
    const fake = join(root, "fake-codesign");
    const log = join(root, "codesign.log");
    await writeFile(
      fake,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$2" in *'leaf[subject.OU] = "ABCDE12345"') ;; *) exit 1 ;; esac\ncase "$3" in *Genuine.app) exit 0 ;; *) exit 3 ;; esac\n`,
      { mode: 0o755 },
    );
    const bin = await mdfind(forged, genuine);
    const r = await sh(await sandboxed(fake), ["--list"], { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    expect(r).toEqual({ code: 0, stdout: `daemon:${genuine}\n[cli]\n[--list]\n`, stderr: "" });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toEqual([
      `--verify -R=anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345" ${forged}`,
      `--verify -R=anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345" ${genuine}`,
    ]);
  });

  test("an unsigned install: no codesign check, the folder rule only", async () => {
    await make({ bundle: join(apps, "Gone.app") }).install();
    apps = join(home, "Applications");
    const app = await fakeApp("Code Gremlin.app");
    const fake = join(root, "fake-codesign");
    await writeFile(fake, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const bin = await mdfind();
    const text = await readFile(target(), "utf8");
    expect(text).toContain("\nteam_id=''\n");
    const r = await sh(await sandboxed(fake), ["--list"], { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    expect(r).toEqual({ code: 0, stdout: `daemon:${app}\n[cli]\n[--list]\n`, stderr: "" });
  });

  test("no app anywhere: exit 5 with a message on stderr, nothing run", async () => {
    await make({ bundle: join(apps, "Gone.app") }).install();
    const bin = await mdfind();
    const r = await sh(await sandboxed(), ["--version"], { PATH: `${bin}:/usr/bin:/bin`, HOME: home, GREMLIN_HOME: join(root, "gh") });
    expect(r.code).toBe(5);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(`Code Gremlin.app is not found (it was installed from ${join(apps, "Gone.app")})`);
  });

  test("the wrapper is valid POSIX sh (sh -n)", async () => {
    await make({ teamId: async () => "ABCDE12345" }).install();
    expect(await sh("-n", [target()], { PATH: "/usr/bin:/bin" })).toEqual({ code: 0, stdout: "", stderr: "" });
  });
});

describe("CLI-237: refresh on the app's start", () => {
  test("an update (same bundle, new version) rewrites the wrapper", async () => {
    const app = await fakeApp("Code Gremlin.app");
    await make({ bundle: app, version: "0.10.2" }).install();
    const cli = make({ bundle: app, version: "0.10.3" });
    expect(await cli.state()).toMatchObject({ state: "installed", version: "0.10.2", current: false });
    expect(await cli.refresh()).toBe(true);
    expect(await cli.state()).toMatchObject({ state: "installed", version: "0.10.3", current: true });
    expect(await cli.refresh()).toBe(false);
  });

  test("a moved app (the recorded bundle is gone) takes the wrapper over; another live copy keeps it", async () => {
    const other = await fakeApp("Other.app");
    const here = await fakeApp("Here.app");
    await make({ bundle: other, version: "0.9.0" }).install();
    expect(await make({ bundle: here }).refresh()).toBe(false);
    expect(parseWrapper(await readFile(target(), "utf8"))).toEqual({ appPath: other, version: "0.9.0" });

    await rm(other, { recursive: true });
    expect(await make({ bundle: here }).refresh()).toBe(true);
    expect(parseWrapper(await readFile(target(), "utf8"))).toEqual({ appPath: here, version: "0.10.3" });
  });

  test("nothing installed or a foreign gremlin: refresh writes nothing", async () => {
    expect(await make().refresh()).toBe(false);
    expect(existsSync(target())).toBe(false);
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(target(), "mine");
    expect(await make().refresh()).toBe(false);
    expect(await readFile(target(), "utf8")).toBe("mine");
  });
});

// REL-240: the app checks ~/.local/bin/gremlin on every start; a big foreign file there is not read whole.
describe("REL-240: bounded read of the installed gremlin", () => {
  test("a foreign file bigger than a wrapper can be: foreign, left alone, never read", async () => {
    const app = await fakeApp("Code Gremlin.app");
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    // Our mark and a valid app line, padded past the cap: still not ours.
    const big = wrapperScript(app, "0.10.0") + "#".repeat(MAX_WRAPPER_BYTES);
    await writeFile(target(), big);
    const cli = make({ bundle: app, version: "0.11.0" });
    expect(await cli.state()).toMatchObject({ state: "foreign" });
    expect(await cli.refresh()).toBe(false);
    expect((await stat(target())).size).toBe(Buffer.byteLength(big));
  });

  test("readSmallFile: the text up to the cap, null past it, a FIFO does not block", async () => {
    const file = join(home, "f");
    await writeFile(file, "x".repeat(10));
    expect(await readSmallFile(file, 10)).toBe("x".repeat(10));
    expect(await readSmallFile(file, 9)).toBeNull();
    const fifo = join(home, "fifo");
    await new Promise<void>((resolve, reject) => execFile("/usr/bin/mkfifo", [fifo], (err) => (err ? reject(err) : resolve())));
    expect(await readSmallFile(fifo, 100)).toBeNull();
  });

  test("a wrapper with a long bundle path stays under the cap", () => {
    expect(Buffer.byteLength(wrapperScript(`/Applications/${"x".repeat(1000)}.app`, "0.11.0", "ABCDE12345"))).toBeLessThan(MAX_WRAPPER_BYTES / 4);
  });
});

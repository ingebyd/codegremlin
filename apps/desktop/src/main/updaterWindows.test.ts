// @vitest-environment node
// WIN-249: each system takes only its own releases from the shared list; what the running Windows app does before it quits
// for an update, and what it tells the helper after. The helper itself: packages/daemon/src/platform/windows-setup.test.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { claimUpdateFolder, commandIn, daemonIn, SETUP, setupFiles } from "@code-gremlin/client/node";
import type { UpdateState } from "../shared/api";
import { WindowsCliCommand } from "./cliCommandWindows";
import { answerProbe, asksToQuit, packagedManifest } from "./startup";
import { macReleases, pickUpdate, Updater, windowsReleases } from "./updater";
import { updateFailureMessage } from "./updateMenu";
import { programEnv, startProblem, WindowsUpdate, type Run, type WindowsUpdateOptions } from "./updaterWindows";

let dir: string;
let app: string;
let files: ReturnType<typeof setupFiles>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "win-update-"));
  app = join(dir, "Code Gremlin");
  files = setupFiles(app);
  mkdirSync(dirname(daemonIn(app)), { recursive: true });
  writeFileSync(daemonIn(app), "old daemon");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SETUP_BYTES = Buffer.from("the installer");
const sha = createHash("sha256").update(SETUP_BYTES).digest("hex");
const GITHUB = "https://github.com/ingebyd/codegremlin/releases/download";

const mac = (v: string) => ({ tag_name: `v${v}`, draft: false, prerelease: true, assets: [file(`v${v}`, `code-gremlin-${v}-mac-arm64.zip`), file(`v${v}`, "SHA256SUMS")] });
const win = (v: string, size = SETUP_BYTES.length) => ({ tag_name: `win-v${v}`, draft: false, prerelease: true, assets: [file(`win-v${v}`, windowsReleases.archiveName(v, "x64"), size), file(`win-v${v}`, "SHA256SUMS")] });
const file = (tag: string, name: string, size = 10) => ({ name, size, browser_download_url: `${GITHUB}/${tag}/${name}` });

describe("one list, two systems", () => {
  const list = [win("0.3.0"), mac("0.12.0"), win("0.2.0"), mac("0.11.5")];
  test("each takes its own releases only", () => {
    expect(pickUpdate(list, "0.11.4", "arm64", macReleases)).toMatchObject({ candidate: { tag: "v0.12.0" }, newest: "0.12.0" });
    expect(pickUpdate(list, "0.1.0", "x64", windowsReleases)).toMatchObject({ candidate: { tag: "win-v0.3.0", archive: { name: "code-gremlin-0.3.0-win-x64-setup.exe" } }, newest: "0.3.0" });
    // A higher number of the other system is no update.
    expect(pickUpdate([mac("9.0.0")], "0.1.0", "x64", windowsReleases)).toEqual({ candidate: null, newest: null });
    expect(pickUpdate([win("99.0.0")], "0.11.4", "arm64", macReleases)).toEqual({ candidate: null, newest: null });
  });
  test("tags that only look alike are nobody's", () => {
    for (const tag of ["win-v1", "win-1.2.3", "win-vv1.2.3", "xwin-v1.2.3", "win-v1.2.3 ", "windows-v1.2.3"]) expect([tag, macReleases.version(tag), tag.endsWith(" ") ? null : windowsReleases.version(tag)]).toEqual([tag, null, null]);
    expect(macReleases.version("win-v1.2.3")).toBeNull();
    expect(windowsReleases.version("v1.2.3")).toBeNull();
  });
  test("a page with the other system's releases only: the next one is read; the first page with an own one is the last", async () => {
    const asked: string[] = [];
    const pages = (own: object, other: (v: string) => object) => [Array.from({ length: 30 }, (_, i) => other(`1.${i}.0`)), [own], [own]];
    const check = async (system: "mac" | "windows", list: object[][]) => {
      asked.length = 0;
      const u = new Updater({
        currentVersion: "0.1.0", arch: system === "mac" ? "arm64" : "x64", cacheDir: join(dir, "c"), bundlePath: null, log: () => {},
        fetch: async (url) => {
          const { searchParams, pathname } = new URL(url);
          if (!pathname.endsWith("/releases")) return new Response("", { status: 404 });
          asked.push(searchParams.get("page") ?? "1");
          return new Response(JSON.stringify(list[Number(searchParams.get("page") ?? 1) - 1] ?? []));
        },
        ...(system === "windows" ? { target: target() } : {}),
      });
      return u.check();
    };
    const own = (release: object) => ({ ...release, assets: [] });
    expect(await check("windows", pages(own(win("0.1.0")), mac))).toMatchObject({ state: "idle", latest: "0.1.0" });
    expect(asked).toEqual(["1", "2"]);
    expect(await check("mac", pages(own(mac("0.1.0")), win))).toMatchObject({ state: "idle", latest: "0.1.0" });
    expect(asked).toEqual(["1", "2"]);
    // As before: one request when the first page has a macOS release.
    await check("mac", [[own(mac("0.1.0")), ...Array.from({ length: 29 }, (_, i) => win(`1.${i}.0`))], [own(mac("0.1.0"))]]);
    expect(asked).toEqual(["1"]);
    // Nothing of this system anywhere: the list ends, so does the check.
    expect(await check("windows", [Array.from({ length: 30 }, (_, i) => mac(`1.${i}.0`))])).toMatchObject({ state: "idle" });
    expect(asked).toEqual(["1", "2"]);
  });
});

/** An installer that unpacks and a daemon that finds the new version fine, unless told otherwise. */
const system = (over: { unpack?: number | Error; prepare?: { code: number; out: string } } = {}) => {
  const calls: string[][] = [];
  const run: Run = async (program, args, _ms, env) => {
    calls.push([program, ...args]);
    if (args.includes("--unpack")) {
      if (over.unpack instanceof Error) throw over.unpack;
      mkdirSync(setupFiles(env!.CODE_GREMLIN_APP_DIR!).stage, { recursive: true });
      return { code: over.unpack ?? 0, out: "" };
    }
    return over.prepare ?? { code: 0, out: "" };
  };
  return { run, calls };
};
function target(over: Partial<WindowsUpdateOptions> = {}) {
  return new WindowsUpdate({ execPath: join(app, "Code Gremlin.exe"), version: "0.1.0", language: () => "ru", log: () => {}, abandoned: () => {}, helper: async () => {}, run: system().run, ...over });
}
function updater(t: WindowsUpdate, releases: object[], body: Buffer | (() => Response) = SETUP_BYTES) {
  const states: UpdateState[] = [];
  const u = new Updater({
    currentVersion: "0.1.0", arch: "x64", cacheDir: t.files.downloads, bundlePath: null, log: () => {}, target: t,
    fetch: async (url) => {
      if (url.includes("/releases?")) return new Response(JSON.stringify(releases));
      if (url.endsWith("SHA256SUMS")) return new Response(`${sha}  ${windowsReleases.archiveName("0.2.0", "x64")}\n`);
      return typeof body === "function" ? body() : new Response(new Uint8Array(body));
    },
  });
  u.onState((s) => states.push(s));
  return { u, states };
}

describe("the update", () => {
  test("downloaded, unpacked next to the app, checked that it starts, then left to the helper", async () => {
    const { run, calls } = system();
    const started: string[][] = [];
    const t = target({ run, helper: async (helper, of) => void started.push([helper, of, readFileSync(helper, "utf8")]) });
    const { u } = updater(t, [win("0.2.0")]);
    expect(await u.check()).toEqual({ state: "ready", version: "0.2.0" });
    // Nothing of the new version ran before the user agreed.
    expect(calls).toEqual([]);
    expect(await u.install("0.2.0")).toEqual({ ok: true });
    const setup = join(files.downloads, "code-gremlin-0.2.0-win-x64-setup.exe");
    expect(calls).toEqual([[setup, "/S", "--unpack"], [daemonIn(app), "setup", "prepare", app, "Code Gremlin.exe", "0.2.0"]]);
    // The helper is the old version's own daemon, outside both folders.
    expect(started).toEqual([[files.helper, app, "old daemon"]]);
    expect(JSON.parse(readFileSync(files.job, "utf8"))).toEqual({ app, exe: "Code Gremlin.exe", from: "0.1.0", to: "0.2.0", installer: setup, language: "ru" });
    expect(u.state).toEqual({ state: "installing", version: "0.2.0" });
    // The app did not quit: it can be asked for again.
    u.notInstalled();
    expect(u.state).toEqual({ state: "ready", version: "0.2.0" });
  });

  test("a cut or changed download is never run", async () => {
    const { run, calls } = system();
    const cut = updater(target({ run }), [win("0.2.0")], SETUP_BYTES.subarray(0, 5));
    expect(await cut.u.check()).toMatchObject({ state: "error", code: "checksum_mismatch" });
    const broken = updater(target({ run }), [win("0.2.0")], () => new Response(new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(3)), c.error(new Error("reset"))) })));
    expect(await broken.u.check()).toMatchObject({ state: "error", code: "network" });
    // The right checksum and another size than the release names.
    const size = updater(target({ run }), [win("0.2.0", SETUP_BYTES.length + 1)]);
    expect(await size.u.check()).toMatchObject({ state: "error", code: "bad_archive" });
    expect(await cut.u.install()).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  test.each([
    ["Windows blocks the installer", { unpack: new Error("spawn UNKNOWN") }, "blocked"],
    ["Windows blocks the new version", { prepare: { code: SETUP.blocked, out: "the app did not start" } }, "blocked"],
    ["a full disk", { unpack: 20 }, "storage"],
    ["files that cannot be written", { unpack: 21 }, "storage"],
    ["somebody's files in the app's folder", { prepare: { code: SETUP.foreign, out: "notes.txt" } }, "foreign_files"],
    ["an installer that fails", { unpack: 2 }, "install_failed"],
  ] as const)("%s: the app goes on as it is, nothing is left next to it", async (_name, over, code) => {
    let helped = 0;
    const t = target({ run: system(over).run, helper: async () => void helped++ });
    const { u } = updater(t, [win("0.2.0")]);
    await u.check();
    expect(await u.install()).toMatchObject({ ok: false, code });
    expect(u.state).toMatchObject({ state: "error", code, version: "0.2.0" });
    expect(helped).toBe(0);
    for (const path of [files.job, files.stage, files.helper]) expect(existsSync(path)).toBe(false);
    // A blocked version is not offered again by the timer, also after a restart; the user may try again.
    expect(await u.check(false)).toMatchObject(code === "blocked" ? { state: "error", code } : { state: "ready" });
    const again = updater(target(), [win("0.2.0")]).u;
    expect(await again.check(false)).toMatchObject(code === "blocked" ? { state: "error", code } : { state: "ready" });
    expect(await again.check(true)).toMatchObject({ state: "ready" });
  });

  test("a version that was blocked does not come back when the download of a later one breaks off", async () => {
    const releases = [win("0.2.0")];
    const { u } = updater(target({ run: system({ unpack: new Error("spawn UNKNOWN") }).run }), releases);
    await u.check();
    await u.install();
    releases.unshift(win("0.3.0"));
    expect(await u.check()).toMatchObject({ state: "error", code: "no_checksums" });
    expect(await u.install()).toMatchObject({ ok: false });
  });

  test("a helper that does not start: the app goes on", async () => {
    const t = target({ helper: async () => Promise.reject(new Error("no answer")) });
    const { u } = updater(t, [win("0.2.0")]);
    await u.check();
    expect(await u.install()).toMatchObject({ ok: false, code: "install_failed" });
    expect(existsSync(files.job)).toBe(false);
  });
});

describe("the start after an update", () => {
  const job = (to: string) => {
    claimUpdateFolder(app);
    writeFileSync(files.job, JSON.stringify({ app, exe: "Code Gremlin.exe", from: "0.0.9", to }));
  };
  test("the new version reports once, only to a helper that waits for it", () => {
    target().reportStart(null);
    expect(existsSync(files.started)).toBe(false);
    job("0.1.0");
    target({ version: "0.0.9" }).reportStart(null);
    expect(existsSync(files.started)).toBe(false);
    const t = target();
    t.reportStart("start_timeout");
    t.reportStart(null);
    expect(JSON.parse(readFileSync(files.started, "utf8"))).toEqual({ version: "0.1.0", ok: false, detail: "start_timeout" });
  });
  test("a version whose page got no daemon to work with does not work, whatever the reason", () => {
    expect(startProblem({ state: "failed", code: "exited_early", detail: "1" })).toBe("exited_early: 1");
    for (const code of ["origin_rejected", "daemon_unreachable", "info_invalid", "stopped"] as const) expect(startProblem({ state: "failed", code })).toBe(code);
    expect(startProblem({ state: "ready", connection: {} as never })).toBeNull();
  });
  test("an update that was cut off before anything moved does not stand in the way of the next one", async () => {
    job("0.2.0");
    writeFileSync(files.helper, "x");
    const t = target();
    expect(await t.settled()).toBe(true);
    expect(existsSync(files.job)).toBe(false);
    job("0.2.0");
    const { u } = updater(t, [win("0.2.0")]);
    await u.check();
    expect(await u.install()).toEqual({ ok: true });
  });
  test("while the helper still needs the installer, the cache stays", async () => {
    claimUpdateFolder(app);
    mkdirSync(files.downloads, { recursive: true });
    const setup = join(files.downloads, windowsReleases.archiveName("0.1.0", "x64"));
    writeFileSync(setup, "x");
    const t = target();
    t.settled = async () => false;
    const { u } = updater(t, [win("0.2.0")]);
    await u.pruneInstalled();
    expect(await u.check()).toMatchObject({ state: "ready" });
    expect(existsSync(setup)).toBe(true);
  });
  test("a data folder named from the current one stays the same for the programs of an update", () => {
    expect(programEnv({ GREMLIN_HOME: "data", A: "1" })).toEqual({ GREMLIN_HOME: resolve("data"), A: "1" });
    expect(programEnv({ A: "1" })).toEqual({ A: "1" });
  });
  test("the old version says once why it is back, and does not offer the failed one by itself", async () => {
    claimUpdateFolder(app);
    writeFileSync(files.failure, JSON.stringify({ code: "not_started", to: "0.2.0", detail: "the app ended with code 3" }));
    const t = target();
    const failure = t.takeFailure()!;
    expect(updateFailureMessage("ru", failure)).toMatchObject({ message: "Обновление до версии 0.2.0 не установлено", detail: expect.stringMatching(/вернулась прежняя[\s\S]*code 3/) });
    expect(t.takeFailure()).toBeNull();
    const { u } = updater(t, [win("0.2.0")]);
    expect(u.state).toMatchObject({ state: "error", code: "not_started", version: "0.2.0" });
    expect(await u.check(false)).toMatchObject({ state: "error", code: "not_started" });
    // A later version is offered as usual.
    expect(await updater(t, [win("0.3.0")]).u.check(false)).toMatchObject({ code: "no_checksums" });
  });
  test("what an update left goes, unless its helper still works; the log stays", async () => {
    job("0.1.0");
    writeFileSync(files.helper, "x");
    mkdirSync(files.old);
    writeFileSync(files.log, "log");
    // The helper still needs the installer in the cache folder and what it removes itself.
    mkdirSync(files.downloads, { recursive: true });
    const setup = join(files.downloads, windowsReleases.archiveName("0.1.0", "x64"));
    writeFileSync(setup, "x");
    const t = target();
    const { u } = updater(t, [win("0.1.0")]);
    const done = Promise.all([t.cleanUp(), u.pruneInstalled(), u.check(false)]);
    await new Promise((r) => setTimeout(r, 400));
    expect([files.old, setup].map((f) => existsSync(f))).toEqual([true, true]);
    rmSync(files.job);
    await done;
    expect(existsSync(setup)).toBe(false);
    expect([files.old, files.helper, files.log].map((f) => existsSync(f))).toEqual([false, false, true]);
  });
  test("a folder of somebody else's with the name of the app's: nothing in it is read, removed or used (WIN-255)", async () => {
    for (const path of [files.old, files.stage, files.downloads]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "backup.txt"), "mine");
    }
    for (const path of [files.helper, files.failure, files.job]) writeFileSync(path, "{}");
    const { run, calls } = system();
    const t = target({ run });
    const { u } = updater(t, [win("0.2.0")]);
    expect(t.takeFailure()).toBeNull();
    await t.cleanUp();
    await u.pruneInstalled();
    expect(await u.check()).toMatchObject({ state: "error", code: "foreign_files", detail: files.folder });
    await expect(t.install("setup.exe", "0.2.0", () => {})).rejects.toMatchObject({ code: "foreign_files" });
    expect(calls).toEqual([]);
    for (const path of [files.old, files.stage, files.downloads]) expect(readFileSync(join(path, "backup.txt"), "utf8")).toBe("mine");
    for (const path of [files.helper, files.failure, files.job]) expect(existsSync(path)).toBe(true);
    expect(existsSync(files.mark)).toBe(false);
  });
  test("an app opened from where it was put aside knows its place and installs nothing", async () => {
    const t = target({ execPath: join(files.old, "Code Gremlin.exe") });
    expect(t.files.folder).toBe(files.folder);
    await expect(t.install("setup.exe", "0.2.0", () => {})).rejects.toMatchObject({ code: "in_use" });
    mkdirSync(files.old, { recursive: true });
    await t.cleanUp();
    expect(existsSync(files.old)).toBe(true);
  });
});

test("a start that is not for the user: the version for the one who asks, the installer's request to quit", () => {
  const codes: number[] = [];
  const answer = join(dir, "answer");
  answerProbe(["app.exe"], "0.1.0", (c) => codes.push(c));
  expect(codes).toEqual([]);
  answerProbe(["app.exe", `--probe=${answer}`], "0.1.0", (c) => codes.push(c));
  expect(readFileSync(answer, "utf8")).toBe("0.1.0");
  answerProbe(["app.exe", `--probe=${join(dir, "no", "such")}`], "0.1.0", (c) => codes.push(c));
  expect(codes).toEqual([0, 1]);
  expect([asksToQuit(["app.exe"]), asksToQuit(["app.exe", "--quit-app"])]).toEqual([false, true]);
});

test("the mark of a test build is read from the packed package.json only", () => {
  expect(packagedManifest(null)).toEqual({});
  writeFileSync(join(dir, "package.json"), JSON.stringify({ appUserModelId: "dev.codegremlin.app", testBuild: "yes" }));
  expect(packagedManifest(dir)).toEqual({ appUserModelId: "dev.codegremlin.app" });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ testBuild: true }));
  expect(packagedManifest(dir)).toEqual({ testBuild: true });
});

test("the `gremlin` command: its folder in PATH through the daemon, its file made when missing", async () => {
  const calls: string[][] = [];
  let inPath = false;
  const env: NodeJS.ProcessEnv = { PATH: "C:\\a" };
  const cli = new WindowsCliCommand(join(app, "Code Gremlin.exe"), "0.1.0", async (program, args) => {
    calls.push([program, ...args]);
    if (args[2] !== "has") inPath = args[2] === "add";
    return { code: 0, out: String(inPath) };
  }, env);
  expect(await cli.state()).toMatchObject({ state: "absent", path: commandIn(app), onPath: true });
  expect(await cli.install()).toEqual({ ok: true });
  // A new tab of the app's own terminal finds it too.
  expect(env.PATH).toBe(`C:\\a;${dirname(commandIn(app))}`);
  expect(readFileSync(commandIn(app), "utf8")).toBe("old daemon");
  expect(await cli.state()).toMatchObject({ state: "installed", version: "0.1.0", appPath: app, current: true });
  expect(await cli.remove()).toEqual({ ok: true });
  expect(env.PATH).toBe("C:\\a");
  expect(await cli.state()).toMatchObject({ state: "absent" });
  expect(calls[1]).toEqual([daemonIn(app), "setup", "path", "add", dirname(commandIn(app))]);

  const broken = new WindowsCliCommand(join(app, "x.exe"), "0.1.0", async () => ({ code: 1, out: "PATH is too long for one more folder" }));
  expect(await broken.install()).toEqual({ ok: false, code: "write_failed", detail: "PATH is too long for one more folder" });
  const dev = new WindowsCliCommand(null, "0.1.0");
  expect(await dev.state()).toEqual({ state: "disabled", reason: "dev" });
  expect(await dev.install()).toEqual({ ok: false, code: "dev" });
});

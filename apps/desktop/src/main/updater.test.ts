// @vitest-environment node
// REL-129: the updater against a stand-in release server (node:http on 127.0.0.1) with real zips made by
// ditto from small fake bundles, and the in-place install on temp folders.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { UpdateState } from "../shared/api";
import {
  archiveName,
  BUNDLE_ID,
  bundleOf,
  cleanupLeftovers,
  compareVersions,
  installBlocker,
  parseChecksums,
  parseVersion,
  pickUpdate,
  readBundleInfo,
  replaceBundle,
  Updater,
  type UpdaterOptions,
} from "./updater";

const v = (s: string) => parseVersion(s)!;

describe("versions", () => {
  test("parse: with or without v, pre-release part, junk refused", () => {
    expect(parseVersion("v0.2.0")).toEqual({ major: 0, minor: 2, patch: 0, pre: [] });
    expect(parseVersion("1.10.3-beta.2")).toEqual({ major: 1, minor: 10, patch: 3, pre: ["beta", "2"] });
    for (const bad of ["0.2", "v01.2.3", "latest", "1.2.3.4", ""]) expect(parseVersion(bad)).toBeNull();
  });
  test("compare: numeric parts, a release above its pre-releases, semver order of pre-releases", () => {
    const order = ["0.1.0", "0.2.0-alpha", "0.2.0-alpha.1", "0.2.0-alpha.beta", "0.2.0-beta.2", "0.2.0-beta.11", "0.2.0", "0.2.1", "0.10.0", "1.0.0"];
    for (let i = 0; i + 1 < order.length; i++) {
      expect(compareVersions(v(order[i]!), v(order[i + 1]!))).toBeLessThan(0);
      expect(compareVersions(v(order[i + 1]!), v(order[i]!))).toBeGreaterThan(0);
    }
    expect(compareVersions(v("v0.3.0"), v("0.3.0"))).toBe(0);
  });
});

const asset = (name: string, size = 10) => ({ name, browser_download_url: `https://example.test/${name}`, size });
const release = (tag: string, assets: object[], extra: object = {}) => ({ tag_name: tag, draft: false, prerelease: true, assets, ...extra });

describe("pickUpdate", () => {
  test("the highest newer release with an archive for this arch; drafts and older ones are skipped", () => {
    const list = [
      release("v0.4.0", [asset(archiveName("0.4.0", "arm64"))], { draft: true }),
      release("v0.3.0", [asset(archiveName("0.3.0", "arm64")), asset("SHA256SUMS")]),
      release("v0.2.1", [asset(archiveName("0.2.1", "arm64")), asset("SHA256SUMS")], { prerelease: false }),
      release("v0.1.0", [asset(archiveName("0.1.0", "arm64"))]),
    ];
    const { candidate, newest } = pickUpdate(list, "0.2.0", "arm64");
    expect(candidate?.version).toBe("0.3.0");
    expect(candidate?.archive.name).toBe("code-gremlin-0.3.0-mac-arm64.zip");
    expect(candidate?.checksums?.name).toBe("SHA256SUMS");
    expect(newest).toBe("0.3.0");
  });
  test("an archive of another architecture is not taken; up to date gives nothing", () => {
    const list = [release("v0.3.0", [asset(archiveName("0.3.0", "x64")), asset("SHA256SUMS")]), release("v0.2.0", [])];
    expect(pickUpdate(list, "0.2.0", "arm64")).toEqual({ candidate: null, newest: "0.3.0" });
    expect(pickUpdate(list, "0.2.0", "x64").candidate?.version).toBe("0.3.0");
    expect(pickUpdate(list, "0.3.0", "x64").candidate).toBeNull();
    expect(pickUpdate({ message: "Not Found" }, "0.2.0", "arm64").candidate).toBeNull();
  });
});

test("parseChecksums: sha256sum text and binary lines", () => {
  const a = "a".repeat(64);
  const b = "B".repeat(64);
  const m = parseChecksums(`${a}  code-gremlin-0.3.0-mac-arm64.zip\n${b} *code-gremlin-0.3.0-mac-arm64.dmg\nnot a line\n`);
  expect(m.get("code-gremlin-0.3.0-mac-arm64.zip")).toBe(a);
  expect(m.get("code-gremlin-0.3.0-mac-arm64.dmg")).toBe("b".repeat(64));
  expect(m.size).toBe(2);
});

test("bundleOf: the .app around the executable", () => {
  expect(bundleOf("/Applications/Code Gremlin.app/Contents/MacOS/Code Gremlin")).toBe("/Applications/Code Gremlin.app");
  expect(bundleOf("/usr/local/bin/electron")).toBeNull();
});

// ---------------------------------------------------------------- fixtures

let dir: string;
let server: Server | null = null;
let routes: Map<string, { status?: number; headers?: Record<string, string>; body: Buffer | string }>;
let base = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rel129-"));
  routes = new Map();
  server = createServer((req, res) => {
    const r = routes.get(req.url ?? "");
    if (!r) {
      res.writeHead(404).end("no");
      return;
    }
    res.writeHead(r.status ?? 200, r.headers ?? {}).end(r.body);
  });
  await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
  server = null;
  await chmod(dir, 0o755).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const plist = (id: string, version: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>Code Gremlin</string>
</dict></plist>
`;

/** A fake `Code Gremlin.app` in `parent`. */
async function fakeApp(parent: string, version: string, id = BUNDLE_ID, name = "Code Gremlin.app", mode = 0o755): Promise<string> {
  const app = join(parent, name);
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await writeFile(join(app, "Contents", "Info.plist"), plist(id, version));
  await writeFile(join(app, "Contents", "MacOS", "Code Gremlin"), `#!/bin/sh\necho ${version}\n`, { mode });
  return app;
}

/** A zip of a fake bundle, as electron-builder makes it (the .app at the top). */
async function fakeZip(version: string, id = BUNDLE_ID, mode = 0o755): Promise<Buffer> {
  const src = await mkdtemp(join(dir, "src-"));
  const app = await fakeApp(src, version, id, "Code Gremlin.app", mode);
  const zip = join(src, "out.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
  return readFile(zip);
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** A release v<version> on the stand-in server; `sums` overrides the SHA256SUMS text (null: no file). */
function publish(version: string, zip: Buffer, sums?: string | null) {
  const name = archiveName(version, "arm64");
  const assets = [{ name, browser_download_url: `${base}/dl/${name}`, size: zip.length }];
  routes.set(`/dl/${name}`, { body: zip });
  if (sums !== null) {
    assets.push({ name: "SHA256SUMS", browser_download_url: `${base}/dl/v${version}/SHA256SUMS`, size: 100 });
    routes.set(`/dl/v${version}/SHA256SUMS`, { body: sums ?? `${sha(zip)}  ${name}\n` });
  }
  routes.set("/repos/ingebyd/codegremlin/releases?per_page=30", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify([{ tag_name: `v${version}`, draft: false, prerelease: true, assets }, { tag_name: "v0.1.0", draft: false, prerelease: true, assets: [] }]),
  });
}

function updater(over: Partial<UpdaterOptions> = {}) {
  const lines: string[] = [];
  const states: UpdateState[] = [];
  const u = new Updater({
    currentVersion: "0.2.0",
    arch: "arm64",
    cacheDir: join(dir, "cache"),
    bundlePath: null,
    apiBase: base,
    fetch: (url, init) => fetch(url, init),
    log: (l) => lines.push(l),
    ...over,
  });
  u.onState((s) => states.push(s));
  return { u, lines, states };
}

// ---------------------------------------------------------------- check and download

describe("check and download", () => {
  test("a newer release: the archive is downloaded, checked and unpacked, the state is ready", async () => {
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u, states } = updater();
    expect(await u.check()).toEqual({ state: "ready", version: "0.2.1" });
    expect(states.map((s) => s.state)).toContain("downloading");
    const app = join(dir, "cache", "app-0.2.1", "Code Gremlin.app");
    expect((await readBundleInfo(app)).version).toBe("0.2.1");
    // A second check keeps the downloaded update.
    expect(await u.check()).toEqual({ state: "ready", version: "0.2.1" });
  });

  test("up to date: idle with the newest version seen", async () => {
    routes.set("/repos/ingebyd/codegremlin/releases?per_page=30", { body: JSON.stringify([release("v0.2.0", []), release("v0.1.0", [])]) });
    const { u } = updater();
    const s = await u.check();
    expect(s).toMatchObject({ state: "idle", latest: "0.2.0" });
  });

  test("the archive does not match SHA256SUMS: rejected, nothing is kept", async () => {
    const zip = await fakeZip("0.2.1");
    publish("0.2.1", zip, `${"0".repeat(64)}  ${archiveName("0.2.1", "arm64")}\n`);
    const { u, lines } = updater();
    expect(await u.check()).toMatchObject({ state: "error", code: "checksum_mismatch" });
    expect(lines.join("\n")).toContain("checksum_mismatch");
    expect(existsSync(join(dir, "cache", archiveName("0.2.1", "arm64")))).toBe(false);
    expect(existsSync(join(dir, "cache", "app-0.2.1"))).toBe(false);
  });

  test("no SHA256SUMS, or it does not list the archive: no update", async () => {
    publish("0.2.1", await fakeZip("0.2.1"), null);
    expect(await updater().u.check(false)).toMatchObject({ state: "error", code: "no_checksums" });
    publish("0.2.1", await fakeZip("0.2.1"), `${"1".repeat(64)}  other.zip\n`);
    expect(await updater().u.check(false)).toMatchObject({ state: "error", code: "no_checksums" });
  });

  test("a wrong archive: not a zip, another app, another version", async () => {
    const junk = Buffer.from("not a zip at all");
    publish("0.2.1", junk);
    expect(await updater().u.check()).toMatchObject({ state: "error", code: "bad_archive" });
    publish("0.2.1", await fakeZip("0.2.1", "com.example.other"));
    expect(await updater().u.check()).toMatchObject({ state: "error", code: "bad_archive" });
    publish("0.2.1", await fakeZip("0.2.2"));
    expect(await updater().u.check()).toMatchObject({ state: "error", code: "version_mismatch" });
  });

  test("with GitHub's API, files only from GitHub over https", async () => {
    const list = [release("v0.2.1", [{ ...asset(archiveName("0.2.1", "arm64")), browser_download_url: "http://evil.test/a.zip" }, asset("SHA256SUMS")])];
    const fake = async () => new Response(JSON.stringify(list));
    const u = new Updater({ currentVersion: "0.2.0", arch: "arm64", cacheDir: join(dir, "c"), bundlePath: null, fetch: fake, log: () => {} });
    expect(await u.check()).toMatchObject({ state: "error", code: "bad_archive" });
  });

  test("an executable without its execute bit is not an app", async () => {
    publish("0.2.1", await fakeZip("0.2.1", BUNDLE_ID, 0o644));
    expect(await updater().u.check()).toMatchObject({ state: "error", code: "bad_archive" });
  });

  test("a cache that cannot be written is a storage error, shown even on a timed check", async () => {
    publish("0.2.1", await fakeZip("0.2.1"));
    await mkdir(join(dir, "cache"));
    await chmod(join(dir, "cache"), 0o555);
    try {
      expect(await updater().u.check(false)).toMatchObject({ state: "error", code: "storage" });
    } finally {
      await chmod(join(dir, "cache"), 0o755);
    }
  });

  test("a newer candidate that fails keeps the downloaded one installable", async () => {
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u } = updater();
    await u.check();
    publish("0.2.2", await fakeZip("0.2.2"), `${"0".repeat(64)}  ${archiveName("0.2.2", "arm64")}\n`);
    expect(await u.check()).toEqual({ state: "ready", version: "0.2.1" });
    expect((await readBundleInfo(join(dir, "cache", "app-0.2.1", "Code Gremlin.app"))).version).toBe("0.2.1");
    // A good 0.2.2 replaces it, and only then the 0.2.1 files go.
    publish("0.2.2", await fakeZip("0.2.2"));
    expect(await u.check()).toEqual({ state: "ready", version: "0.2.2" });
    expect((await readdir(join(dir, "cache"))).sort()).toEqual(["app-0.2.2", archiveName("0.2.2", "arm64")]);
  });

  test("a withdrawn release is not offered any more", async () => {
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u } = updater();
    await u.check();
    routes.set("/repos/ingebyd/codegremlin/releases?per_page=30", { body: JSON.stringify([release("v0.2.0", [])]) });
    expect(await u.check()).toMatchObject({ state: "idle", latest: "0.2.0" });
    expect(await u.install()).toMatchObject({ ok: false });
    expect(await readdir(join(dir, "cache"))).toEqual([]);
  });

  test("at start the cache of the running version or older goes, a newer one stays", async () => {
    const cache = join(dir, "cache");
    for (const n of ["app-0.2.0", "app-0.1.0", "app-0.2.1", archiveName("0.2.0", "arm64"), `${archiveName("0.1.0", "arm64")}.part`, archiveName("0.2.1", "arm64"), "junk"]) await mkdir(join(cache, n), { recursive: true });
    await updater().u.pruneInstalled();
    expect((await readdir(cache)).sort()).toEqual(["app-0.2.1", archiveName("0.2.1", "arm64")]);
  });

  test("a newer release without an archive for this Mac says so", async () => {
    routes.set("/repos/ingebyd/codegremlin/releases?per_page=30", { body: JSON.stringify([release("v0.3.0", [asset(archiveName("0.3.0", "x64"))])]) });
    expect(await updater().u.check()).toMatchObject({ state: "error", code: "no_archive", detail: "0.3.0" });
  });

  test("network error: shown on «Проверить обновления», quiet on a timed check", async () => {
    const dead = "http://127.0.0.1:9";
    const manual = updater({ apiBase: dead });
    expect(await manual.u.check(true)).toMatchObject({ state: "error", code: "network" });
    const timed = updater({ apiBase: dead });
    expect(await timed.u.check(false)).toEqual({ state: "idle" });
    expect(timed.lines.join("\n")).toContain("network");
    // A broken download is a network error too, and the partial file goes.
    const zip = await fakeZip("0.2.1");
    publish("0.2.1", zip);
    routes.set(`/dl/${archiveName("0.2.1", "arm64")}`, { status: 500, body: "boom" });
    expect(await updater().u.check(true)).toMatchObject({ state: "error", code: "network" });
    expect((await readdir(join(dir, "cache"))).filter((n) => n.endsWith(".part"))).toEqual([]);
  });

  test("API limit: rate_limited, quiet on a timed check", async () => {
    routes.set("/repos/ingebyd/codegremlin/releases?per_page=30", { status: 403, headers: { "x-ratelimit-remaining": "0" }, body: "{}" });
    expect(await updater().u.check(true)).toMatchObject({ state: "error", code: "rate_limited" });
    expect(await updater().u.check(false)).toEqual({ state: "idle" });
  });

  test("a failed check later keeps a downloaded update ready", async () => {
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u } = updater();
    await u.check();
    routes.clear();
    expect(await u.check(true)).toEqual({ state: "ready", version: "0.2.1" });
  });
});

// ---------------------------------------------------------------- install

describe("install", () => {
  test("replaces the bundle in place, the old one goes aside and is cleaned up at the next start", async () => {
    const apps = join(dir, "Applications");
    await mkdir(apps);
    const bundle = await fakeApp(apps, "0.2.0");
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u, lines } = updater({ bundlePath: bundle });
    await u.check();
    expect(await u.install()).toEqual({ ok: true });
    expect((await readBundleInfo(bundle)).version).toBe("0.2.1");
    expect(lines.join("\n")).toMatch(/installed in/);
    const aside = (await readdir(apps)).filter((n) => n !== "Code Gremlin.app");
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^\.Code Gremlin\.app\.old-\d+$/);
    expect((await readBundleInfo(join(apps, aside[0]!))).version).toBe("0.2.0");
    // The quarantine flag does not come along.
    expect(execFileSync("/usr/bin/xattr", ["-r", bundle], { encoding: "utf8" })).not.toContain("com.apple.quarantine");
    expect(await cleanupLeftovers(bundle)).toHaveLength(1);
    expect(await readdir(apps)).toEqual(["Code Gremlin.app"]);
  });

  test("a folder that cannot be written: a clear error, the old app is untouched", async () => {
    const apps = join(dir, "ro");
    await mkdir(apps);
    const bundle = await fakeApp(apps, "0.2.0");
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u } = updater({ bundlePath: bundle });
    await u.check();
    await chmod(apps, 0o555);
    try {
      expect(await u.install()).toMatchObject({ ok: false, code: "not_writable" });
      expect(u.state).toMatchObject({ state: "error", code: "not_writable", version: "0.2.1" });
      expect((await readBundleInfo(bundle)).version).toBe("0.2.0");
    } finally {
      await chmod(apps, 0o755);
    }
    expect(await readdir(apps)).toEqual(["Code Gremlin.app"]);
  });

  test("from a disk image or a translocated copy: refused with its own code", async () => {
    expect((await installBlocker("/Volumes/Code Gremlin/Code Gremlin.app"))?.code).toBe("dmg");
    expect((await installBlocker("/private/var/folders/x/AppTranslocation/ABC/d/Code Gremlin.app"))?.code).toBe("translocated");
  });

  test("a failed copy leaves the old app and nothing next to it", async () => {
    const apps = join(dir, "Apps");
    await mkdir(apps);
    const bundle = await fakeApp(apps, "0.2.0");
    const staged = await fakeApp(await mkdtemp(join(dir, "st-")), "0.2.1");
    await expect(
      replaceBundle(staged, bundle, { id: BUNDLE_ID, version: "0.2.1" }, {
        copy: async (_from, to) => {
          await mkdir(to);
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");
    expect(await readdir(apps)).toEqual(["Code Gremlin.app"]);
    expect((await readBundleInfo(bundle)).version).toBe("0.2.0");
  });

  test("install waits for a running check, refuses a second install, and no check starts meanwhile", async () => {
    const apps = join(dir, "A");
    await mkdir(apps);
    const bundle = await fakeApp(apps, "0.2.0");
    publish("0.2.1", await fakeZip("0.2.1"));
    let copies = 0;
    const { u } = updater({
      bundlePath: bundle,
      copy: async (from, to) => {
        copies++;
        execFileSync("/usr/bin/ditto", [from, to]);
      },
    });
    await u.check();
    const recheck = u.check(true);
    const first = u.install();
    const second = u.install();
    expect(await second).toMatchObject({ ok: false });
    // A check asked for meanwhile does not run: it answers with the state as it is.
    expect(await u.check()).toEqual(u.state);
    expect(await first).toEqual({ ok: true });
    await recheck;
    expect(copies).toBe(1);
    expect((await readBundleInfo(bundle)).version).toBe("0.2.1");
  });

  test("the badge's version is installed, not one downloaded after the click", async () => {
    const apps = join(dir, "B");
    await mkdir(apps);
    const bundle = await fakeApp(apps, "0.2.0");
    publish("0.2.1", await fakeZip("0.2.1"));
    const { u } = updater({ bundlePath: bundle });
    await u.check();
    publish("0.2.2", await fakeZip("0.2.2"));
    const recheck = u.check();
    expect(await u.install("0.2.1")).toMatchObject({ ok: false, code: "install_failed" });
    await recheck;
    expect(u.state).toEqual({ state: "ready", version: "0.2.2" });
    expect((await readBundleInfo(bundle)).version).toBe("0.2.0");
    expect(await u.install("0.2.2")).toEqual({ ok: true });
  });

  test("a zip that does not unpack leaves no half app in the cache", async () => {
    publish("0.2.1", Buffer.from("PK\u0003\u0004 broken"));
    expect(await updater().u.check()).toMatchObject({ state: "error", code: "bad_archive" });
    expect(existsSync(join(dir, "cache", "app-0.2.1"))).toBe(false);
  });

  test("nothing downloaded: install refuses", async () => {
    expect(await updater({ bundlePath: join(dir, "x.app") }).u.install()).toMatchObject({ ok: false });
  });
});

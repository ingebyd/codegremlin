import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonInfoPath, daemonToken, removeDaemonInfo, tokenMatches, writeDaemonInfo } from "./daemon-info.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-home-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("daemonToken: GREMLIN_TOKEN when set, else 32 random bytes as hex", () => {
  expect(daemonToken({ GREMLIN_TOKEN: "known" })).toBe("known");
  const a = daemonToken({});
  expect(a).toMatch(/^[0-9a-f]{64}$/);
  expect(daemonToken({ GREMLIN_TOKEN: "" })).not.toBe(a);
  expect(daemonToken({ GREMLIN_TOKEN: "" })).toMatch(/^[0-9a-f]{64}$/);
});

test("tokenMatches accepts only the exact non-empty token", () => {
  expect(tokenMatches("secret", "secret")).toBe(true);
  for (const given of ["", "secre", "secret ", "SECRET", undefined, null, 42, ["secret"]]) {
    expect(tokenMatches(given, "secret")).toBe(false);
  }
});

test("writeDaemonInfo creates GREMLIN_HOME and an owner-only file, leaving no temp files", async () => {
  const path = daemonInfoPath({ GREMLIN_HOME: join(home, "nested") });
  await writeDaemonInfo(path, { port: 1, pid: 2, token: "t", startedAt: 3 });
  await writeDaemonInfo(path, { port: 4, pid: 5, token: "u", startedAt: 6 });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ port: 4, pid: 5, token: "u", startedAt: 6 });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(join(home, "nested"))).mode & 0o777).toBe(0o700);
  expect(await readdir(join(home, "nested"))).toEqual(["daemon.json"]);
});

test("removeDaemonInfo removes only a file with our pid", async () => {
  const path = join(home, "daemon.json");
  await writeDaemonInfo(path, { port: 1, pid: 999_999, token: "t", startedAt: 3 });
  await removeDaemonInfo(path, 123);
  expect(await Bun.file(path).exists()).toBe(true);
  await removeDaemonInfo(path, 999_999);
  expect(await Bun.file(path).exists()).toBe(false);
  // Missing file: nothing to do.
  await removeDaemonInfo(path, 999_999);
});

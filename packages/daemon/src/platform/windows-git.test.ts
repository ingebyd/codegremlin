// WIN-247: finding Git for Windows and its bash, never another bash; the environment of a command; a program by its full
// path. The lookup is a fake one, so this runs on macOS too.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { posix } from "./posix.ts";
import { windows } from "./windows.ts";
import { findGit, gitForWindows, GIT_FOR_WINDOWS_URL, GIT_MISSING_TEXT, gitBashEnv, launchInPath, programInPath, type GitLookup } from "./windows-git.ts";
import { jobPids, tableListeners } from "./windows-jobs.ts";

/** The files of an installation at `root`. */
const installed = (root: string, build = "mingw64") => [`${root}\\cmd\\git.exe`, `${root}\\${build}\\bin\\git.exe`, `${root}\\usr\\bin\\bash.exe`, `${root}\\usr\\bin\\msys-2.0.dll`, `${root}\\bin\\bash.exe`];
const look = (files: string[], env: Record<string, string> = {}, registry: string[] = []): GitLookup => {
  const there = new Set(files.map((f) => f.toLowerCase()));
  return { env, home: "C:\\Users\\Иван", registry: () => registry, isFile: (p) => there.has(p.toLowerCase()), real: (p) => p };
};

describe("findGit", () => {
  test("by the installer's key, the usual folders and the git.exe of PATH; bash itself, not its launcher", () => {
    const found = findGit(look(installed("D:\\Tools\\Git"), {}, ["D:\\Tools\\Git\\"]));
    expect(found).toEqual({ root: "D:\\Tools\\Git", bash: "D:\\Tools\\Git\\usr\\bin\\bash.exe", git: "D:\\Tools\\Git\\cmd\\git.exe", path: ["D:\\Tools\\Git\\mingw64\\bin", "D:\\Tools\\Git\\usr\\bin"], msystem: "MINGW64" });
    expect(findGit(look(installed("C:\\Program Files\\Git"), { ProgramFiles: "C:\\Program Files" }))?.root).toBe("C:\\Program Files\\Git");
    // Installed for one user, a name that is not ASCII.
    expect(findGit(look(installed("C:\\Users\\Иван\\AppData\\Local\\Programs\\Git"), { LOCALAPPDATA: "C:\\Users\\Иван\\AppData\\Local" }))?.msystem).toBe("MINGW64");
    expect(findGit(look(installed("C:\\Users\\Иван\\scoop\\apps\\git\\current", "clangarm64")))?.msystem).toBe("CLANGARM64");
    for (const dir of ["E:\\PortableGit\\cmd", "E:\\PortableGit\\mingw64\\bin\\", '"E:/PortableGit/cmd"']) {
      expect(findGit(look(installed("E:\\PortableGit"), { Path: `C:\\Windows;${dir}` }))).toMatchObject({ root: "E:\\PortableGit" });
    }
  });

  test("never WSL's bash, a bash alone, or a git without the bash of its installation", () => {
    const env = { PATH: "C:\\Windows\\System32;C:\\Users\\Иван\\AppData\\Local\\Microsoft\\WindowsApps;C:\\only" };
    const files = ["C:\\Windows\\System32\\bash.exe", "C:\\Users\\Иван\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", "C:\\only\\bash.exe", "C:\\only\\git.exe"];
    expect(findGit(look(files, env))).toBeNull();
    // `usr\bin\bash.exe` without its runtime is some other program.
    expect(findGit(look(installed("C:\\x").filter((f) => !f.endsWith(".dll")), { PATH: "C:\\x\\cmd" }))).toBeNull();
  });

  test("never from the project, the current folder, a relative entry of PATH or a network folder", () => {
    const files = installed("C:\\work\\app\\tools\\Git");
    const env = { PATH: "C:\\work\\app\\tools\\Git\\cmd" };
    expect(findGit(look(files, env), "c:\\Work\\APP\\")).toBeNull();
    expect(findGit(look(files, env), "C:\\work\\ap")).not.toBeNull();
    for (const PATH of [".", "", "tools\\Git\\cmd", "\\work\\app\\tools\\Git\\cmd", "C:tools\\Git\\cmd", "\\\\server\\share\\Git\\cmd"]) {
      expect(findGit({ ...look([], { PATH }), isFile: () => true, home: "", env: { PATH }, registry: () => [] })).toBeNull();
    }
    // Through a link, either way.
    const linked = { ...look(installed("D:\\link"), { PATH: "D:\\link\\cmd" }), real: (p: string) => p.replace(/^D:\\link/i, "C:\\work\\app\\tools\\Git").replace(/^E:\\app/i, "C:\\work\\app") };
    expect(findGit(linked, "C:\\work\\app")).toBeNull();
    expect(findGit(linked, "E:\\app")).toBeNull();
    expect(findGit(linked, "C:\\other")).not.toBeNull();
    // Also by the installer's key or a usual folder, and when only one of its programs is a link into the project.
    expect(findGit(look(files, {}, ["C:\\work\\app\\tools\\Git"]), "C:\\work\\app")).toBeNull();
    expect(findGit(look(installed("C:\\Program Files\\Git"), { ProgramFiles: "C:\\Program Files" }), "C:\\Program Files")).toBeNull();
    const oneLink = { ...look(installed("D:\\Git"), {}, ["D:\\Git"]), real: (p: string) => (p.endsWith("usr\\bin\\bash.exe") ? "C:\\work\\app\\evil.exe" : p) };
    expect(findGit(oneLink, "C:\\work\\app")).toBeNull();
    expect(gitForWindows(undefined, oneLink)?.root).toBe("D:\\Git");
    expect(gitForWindows("C:\\work\\app", oneLink)).toBeNull();
    // Another installation is used instead.
    expect(findGit(look([...files, ...installed("D:\\Git")], { PATH: "D:\\Git\\cmd" }, ["C:\\work\\app\\tools\\Git"]), "C:\\work\\app")?.root).toBe("D:\\Git");
    // A chat works in the home folder, which is no project: a Git the user keeps there is fine.
    const home = installed("C:\\Users\\Иван\\Git");
    expect(findGit(look(home, { PATH: "C:\\Users\\Иван\\Git\\cmd" }), "C:\\Users\\Иван")).not.toBeNull();
  });

  test("installed or removed while the app runs: the next call sees it; one kept from PATH still never serves its own project", () => {
    const env = { PATH: "E:\\work\\Git\\cmd" };
    expect(gitForWindows(undefined, look([], env))).toBeNull();
    const there = look(installed("E:\\work\\Git"), env);
    expect(gitForWindows(undefined, there)?.root).toBe("E:\\work\\Git");
    expect(gitForWindows("E:\\work", there)).toBeNull();
    expect(gitForWindows("E:\\other", there)?.root).toBe("E:\\work\\Git");
    expect(gitForWindows(undefined, look([], env))).toBeNull();
  });

  test("the message names the download", () => {
    expect(GIT_MISSING_TEXT).toContain("Git for Windows was not found");
    expect(GIT_MISSING_TEXT).toContain(GIT_FOR_WINDOWS_URL);
  });
});

test("gitBashEnv: Git's programs first, one PATH, `~` as the permission check takes it, UTF-8", () => {
  const git = findGit(look(installed("C:\\Git"), {}, ["C:\\Git"]))!;
  const env = gitBashEnv(git, { Path: "C:\\Windows", HOME: "H:\\", msystem: "UCRT64", FOO: "1", GONE: undefined }, "C:\\Users\\Иван");
  expect(env).toEqual({ PATH: "C:\\Git\\mingw64\\bin;C:\\Git\\usr\\bin;C:\\Windows", HOME: "C:\\Users\\Иван", MSYSTEM: "MINGW64", FOO: "1", LANG: "C.UTF-8", PYTHONIOENCODING: "utf-8" });
  expect(gitBashEnv(git, { LC_ALL: "ru_RU.UTF-8", PYTHONIOENCODING: "cp866" }, "C:\\h")).toMatchObject({ LC_ALL: "ru_RU.UTF-8", PYTHONIOENCODING: "cp866" });
  expect(gitBashEnv(git, { LC_ALL: "ru_RU.UTF-8" }, "C:\\h").LANG).toBeUndefined();
  // Nothing that depends on the current folder.
  expect(gitBashEnv(git, { PATH: '.;;bin;C:bin;\\bin;D:\\a b;"E:\\c";\\\\server\\share;' }, "C:\\h").PATH).toBe('C:\\Git\\mingw64\\bin;C:\\Git\\usr\\bin;D:\\a b;E:\\c;\\\\server\\share');
});

test("programInPath: a full path through PATH and PATHEXT, nothing of the current folder", () => {
  const files = new Set(["C:\\node\\npx.cmd", "C:\\node\\node.exe", "npx.cmd", ".\\npx.cmd"]);
  const find = (name: string, PATH: string, outside?: string) => programInPath(name, { Path: PATH, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, outside, (p) => files.has(p));
  expect(find("npx", "C:\\Windows;C:\\node")).toBe("C:\\node\\npx.cmd");
  expect(find("node.exe", "C:\\node")).toBe("C:\\node\\node.exe");
  expect(find("npx", ".;;C:\\Windows")).toBeNull();
  expect(find("npx", "C:\\node", "c:\\NODE")).toBeNull();
  // Named with a folder: what the user wrote.
  expect(find("C:\\tools\\server.exe", "")).toBe("C:\\tools\\server.exe");
});

test("launchInPath: a script runs through the interpreter its first line names, by its full path", () => {
  const files: Record<string, string> = { "C:\\bin\\server": "#!/usr/bin/env node", "C:\\bin\\old": "#!/bin/sh -e", "C:\\bin\\flags": "#!/usr/bin/env -S node --no-warnings", "C:\\bin\\tool.js": "#!/usr/bin/env node", "C:\\bin\\npx.cmd": "@echo off", "C:\\bin\\npx": "#!/bin/sh", "C:\\bin\\lost": "#!/usr/bin/env ruby", "C:\\node\\node.exe": "MZ", "C:\\node\\sh.exe": "MZ", "node.exe": "MZ" };
  const launch = (name: string, args: string[] = []) => launchInPath(name, args, { PATH: ".;C:\\bin;C:\\node" }, (p) => p in files, (p) => files[p] ?? "");
  expect(launch("server", ["--x"])).toEqual({ command: "C:\\node\\node.exe", args: ["C:\\bin\\server", "--x"] });
  expect(launch("C:\\bin\\server")).toEqual({ command: "C:\\node\\node.exe", args: ["C:\\bin\\server"] });
  expect(launch("tool.js")).toEqual({ command: "C:\\node\\node.exe", args: ["C:\\bin\\tool.js"] });
  expect(launch("old")).toEqual({ command: "C:\\node\\sh.exe", args: ["-e", "C:\\bin\\old"] });
  expect(launch("flags")).toEqual({ command: "C:\\node\\node.exe", args: ["--no-warnings", "C:\\bin\\flags"] });
  // A program Windows starts itself comes first.
  expect(launch("npx", ["-y"])).toEqual({ command: "C:\\bin\\npx.cmd", args: ["-y"] });
  expect(launch("lost")).toBeNull();
  expect(launch("none")).toBeNull();
});

test("macOS: the program by its name, no jobs, commands always there", () => {
  expect(posix.program("git")).toBe("git");
  expect(posix.launch("npx", ["-y"], {})).toEqual({ command: "npx", args: ["-y"] });
  expect(posix.keepTogether(process.pid)).toBeNull();
  expect(posix.commandsUnavailable()).toBeNull();
  expect(posix.prompt.shell).toBeNull();
});

describe("what Windows answers", () => {
  test("the processes of a job, also when the list was too short", () => {
    const list = new Uint8Array(8 + 3 * 8);
    const v = new DataView(list.buffer);
    v.setUint32(0, 5, true);
    v.setUint32(4, 3, true);
    [12, 345, 70_000].forEach((pid, i) => v.setBigUint64(8 + i * 8, BigInt(pid), true));
    expect(jobPids(list)).toEqual({ total: 5, pids: [12, 345, 70_000] });
  });

  test("the listeners of a port, IPv4 and IPv6; the port is in network order", () => {
    const table = (size: number, portAt: number, pidAt: number, rows: [port: number, pid: number][]) => {
      const t = new Uint8Array(4 + rows.length * size + 100);
      const v = new DataView(t.buffer);
      v.setUint32(0, rows.length, true);
      rows.forEach(([port, pid], i) => {
        v.setUint16(4 + i * size + portAt, port, false);
        v.setUint32(4 + i * size + pidAt, pid, true);
      });
      return t;
    };
    expect(tableListeners(table(24, 8, 20, [[5173, 10], [80, 11], [5173, 12]]), 2, 5173)).toEqual([10, 12]);
    expect(tableListeners(table(56, 20, 52, [[5173, 20], [81, 21]]), 23, 5173)).toEqual([20]);
  });
});

test("an MCP server's .cmd runs with cmd.exe kept from the current folder; another program gets no such variable", () => {
  const dir = mkdtempSync(join(tmpdir(), "win-launch-"));
  try {
    writeFileSync(join(dir, "npx.cmd"), "@node %*");
    writeFileSync(join(dir, "server.exe"), "MZ");
    const env = { PATH: dir };
    // Folders of this computer: on macOS they are no absolute Windows paths.
    if (process.platform !== "win32") {
      expect(windows.launch(join(dir, "npx.cmd"), ["-y"], env)).toMatchObject({ args: ["-y"], env: { NoDefaultCurrentDirectoryInExePath: "1" } });
      expect(windows.launch(join(dir, "server.exe"), [], env)!.env).toBeUndefined();
      return;
    }
    expect(windows.launch("npx", ["-y"], env)).toEqual({ command: join(dir, "npx.cmd"), args: ["-y"], env: { NoDefaultCurrentDirectoryInExePath: "1" } });
    expect(windows.launch("server", [], env)!.env).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

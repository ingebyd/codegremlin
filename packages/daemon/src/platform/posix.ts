// macOS: signals, process groups, `ps` and file modes.
import { execFile, spawn } from "node:child_process";
import { renameSync } from "node:fs";
import { open, rename, writeFile } from "node:fs/promises";
import { commandEnv } from "./command-env.ts";
import { posixCommands } from "./posix-commands.ts";
import { posixPaths } from "./posix-paths.ts";
import type { HostPlatform } from "./types.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const posix: HostPlatform = {
  paths: posixPaths,
  commands: posixCommands,

  /** From `ps -o lstart`, asked in UTC and the C locale so the zone of this process does not matter. */
  processStartedAt(pid, signal) {
    return new Promise((resolve) => {
      // `signal` (REL-241, codex round 2): a caller that stopped waiting stops `ps` too, so its process can end.
      execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 5000, ...(signal ? { signal } : {}) }, (err, stdout) => {
        if (err) return resolve(null);
        // "Sun Dec 13 20:06:10 2026"
        const [, mon, day, time, year] = String(stdout).trim().split(/\s+/);
        const [h, m, s] = (time ?? "").split(":").map(Number);
        const month = MONTHS.indexOf(mon ?? "");
        const at = Date.UTC(Number(year), month, Number(day), h!, m!, s!);
        resolve(month < 0 || !Number.isFinite(at) ? null : at);
      });
    });
  },

  // The signal goes out before the first await: nothing comes between the caller's last check and it.
  async stopDaemon({ pid, child }) {
    try {
      if (child) child.kill("SIGTERM");
      else process.kill(pid, "SIGTERM");
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ESRCH";
    }
  },
  onStopRequest(_token, stop) {
    process.on("SIGTERM", () => stop("SIGTERM"));
  },

  groupOptions: { detached: true },
  groupOf: ({ pid }) => ({
    end(signal) {
      if (pid === undefined) return;
      try {
        // Negative pid: the whole process group.
        process.kill(-pid, signal);
      } catch {
        // Already gone.
      }
    },
    release() {},
  }),

  replaceFile: rename,
  replaceFileSync: renameSync,
  readable: async () => {},
  writeFile: (path, content) => writeFile(path, content, "utf8"),
  fileProblem: () => null,
  fileModes: true,
  protectHome: async () => [],
  protectFile: async () => null,
  makePrivateFile: async (path, mode) => ({ file: await open(path, "wx", mode), open: null }),
  regainFolder: async () => {},

  /** Ethernet and Wi-Fi are `en0`, `en1`...; VPNs and tunnels (`utun`, `ipsec`, `ppp`) and bridges have other names. */
  lanCards: () => (adapter) => /^en\d+$/.test(adapter),

  gitOptions: [],
  openFilesHoldFolders: false,

  startShell: (command, { cwd, env }) => ({
    child: spawn("/bin/bash", ["-c", command], {
      cwd,
      env: commandEnv(env, false),
      // Own process group, so everything the command starts can be stopped as a unit.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }),
    job: null,
  }),
  commandsUnavailable: () => null,
  prompt: { system: process.platform, shell: null },
  keepTogether: () => null,
  program: (name) => name,
  launch: (command, args) => ({ command, args }),
  legacyData: true,
};

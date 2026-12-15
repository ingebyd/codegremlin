// Windows 11 (WIN-245). Where Node has no call for it, the answer comes from Windows PowerShell 5.1, a part of every
// Windows, started by its full path. Its output here is numbers and ASCII only: adapter names are localized, and Bun's
// `os.networkInterfaces()` garbles the ones that are not ASCII, so nothing is matched by name.
import { execFile } from "node:child_process";
import { renameSync } from "node:fs";
import { lstat, open, readdir, rename } from "node:fs/promises";
import { join } from "node:path/win32";
import { requestStop, serveStop } from "./stop-channel.ts";
import type { HostPlatform } from "./types.ts";
import { homedir } from "node:os";
import { ownFolder, windowsAcl } from "./windows-acl.ts";
import { windowsCommands } from "./windows-commands.ts";
import { isHeld, whileHeld, waitReadable, windowsFileProblem, writeHeldFile } from "./windows-files.ts";
import { GIT_MISSING_TEXT, gitForWindows, launchInPath } from "./windows-git.ts";
import { windowsPaths } from "./windows-paths.ts";
import { keepTogether, startGitBash, WINDOWS_SHELL_NOTE, windowsGroup, windowsProgram } from "./windows-shell.ts";

const system32 = (...parts: string[]) => join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);

/** Runs a PowerShell script: its output. Rejects when it fails, takes too long or is aborted. */
function powershell(script: string, timeoutMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> {
  const args = ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';${script}`];
  return new Promise((resolve, reject) => {
    execFile(system32("WindowsPowerShell", "v1.0", "powershell.exe"), args, { timeout: timeoutMs, windowsHide: true, encoding: "utf8", ...(signal ? { signal } : {}), ...(env ? { env } : {}) }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });
}

/** Gives the user access to one folder. The folder is in a variable: no quotes to get wrong. */
const REGAIN = [
  "$d=$env:GREMLIN_REGAIN",
  "$a=Get-Acl -LiteralPath $d",
  "$me=[Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me,'FullControl',$env:GREMLIN_REGAIN_INHERIT,'None','Allow')))",
  "$api=Add-Type -PassThru -Namespace Gremlin -Name Acl -MemberDefinition '[DllImport(\"advapi32.dll\",CharSet=CharSet.Unicode,SetLastError=true)] public static extern bool SetFileSecurityW(string path,int what,byte[] descriptor);'",
  "if(-not $api::SetFileSecurityW($d,4,$a.GetSecurityDescriptorBinaryForm())){throw 'SetFileSecurity'}",
].join(";");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Where the daemon of pid `pid` takes requests to stop. */
export const stopPipe = (pid: number) => `\\\\.\\pipe\\code-gremlin-daemon-${pid}`;

/** A virus scanner or an indexer may hold a file for a moment after it was written: the move is tried again this long. */
const REPLACE_MS = 2000;
const REPLACE_SYNC_MS = 500;

export async function replaceHeldFile(from: string, to: string, move: (from: string, to: string) => Promise<void> = rename, forMs = REPLACE_MS): Promise<void> {
  await whileHeld(() => move(from, to), forMs);
}

/** The same for callers that cannot wait, for less time: the whole process stands still meanwhile. */
export function replaceHeldFileSync(from: string, to: string, move: (from: string, to: string) => void = renameSync, forMs = REPLACE_SYNC_MS): void {
  const until = Date.now() + forMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 100)) {
    try {
      return move(from, to);
    } catch (err) {
      if (!isHeld(err) || Date.now() + wait > until) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** The network adapters and IPv4 addresses, for `lanAddresses`. */
const ADAPTERS = [
  "$a=@(Get-NetAdapter|ForEach-Object{@{index=[int]$_.ifIndex;hardware=[bool]$_.HardwareInterface;type=[int]$_.InterfaceType;medium=[int]$_.NdisPhysicalMedium;mac=[string]$_.MacAddress}})",
  "$i=@(Get-NetIPAddress -AddressFamily IPv4|ForEach-Object{@{index=[int]$_.InterfaceIndex;address=[string]$_.IPAddress}})",
  "ConvertTo-Json -Compress -Depth 4 @{adapters=$a;addresses=$i}",
].join(";");

/** Interface types (IANA ifType) of cable and Wi-Fi; a mobile modem (243, 244), a tunnel (131) and PPP (23) are others. */
const CARD_TYPES = new Set([6, 71]);
/** NDIS physical medium of a Bluetooth network, which has the type of a cable. */
const BLUETOOTH = 10;

interface Adapter {
  index: number;
  /** Windows' own mark of an adapter that is a device, not a driver's: false for VPN, TUN/TAP, Hyper-V, WSL, Docker. */
  hardware: boolean;
  type: number;
  medium: number;
  mac: string;
}

/**
 * The addresses on Wi-Fi and cable adapters, from the output of `ADAPTERS`. With a Hyper-V external switch the card
 * itself has no address: the switch's adapter carries it, with the card's MAC, and counts as the card. A virtual
 * network of Hyper-V, WSL or Docker has a MAC of its own.
 */
export function lanAddresses(json: string): Set<string> {
  const { adapters, addresses } = JSON.parse(json) as { adapters: Adapter[]; addresses: { index: number; address: string }[] };
  const cards = adapters.filter((a) => a.hardware && CARD_TYPES.has(a.type) && a.medium !== BLUETOOTH);
  const macs = new Set(cards.map((a) => a.mac).filter(Boolean));
  const indexes = new Set(adapters.filter((a) => cards.includes(a) || (CARD_TYPES.has(a.type) && macs.has(a.mac))).map((a) => a.index));
  // An address that another adapter (a VPN) has too does not tell whose network it is: left out.
  const others = new Set(addresses.filter((a) => !indexes.has(a.index)).map((a) => a.address));
  return new Set(addresses.filter((a) => indexes.has(a.index) && !others.has(a.address)).map((a) => a.address));
}

export const windows: HostPlatform = {
  paths: windowsPaths,
  commands: windowsCommands,

  async processStartedAt(pid, signal) {
    try {
      const ticks = Number((await powershell(`(Get-Process -Id ${Math.trunc(pid)}).StartTime.ToFileTimeUtc()`, 5000, signal)).trim());
      // 100 ns since 1601.
      const at = Math.floor(ticks / 10_000_000) * 1000 - 11_644_473_600_000;
      return ticks > 0 && Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  },

  async stopDaemon({ pid, token }) {
    return (await requestStop(stopPipe(pid), token, pid)) || !alive(pid);
  },
  async onStopRequest(token, stop) {
    await serveStop(stopPipe(process.pid), token, process.pid, () => stop("stop request"));
  },

  groupOptions: { windowsHide: true },
  groupOf: windowsGroup,

  replaceFile: (from, to) => replaceHeldFile(from, to),
  replaceFileSync: (from, to) => replaceHeldFileSync(from, to),
  readable: waitReadable,
  writeFile: (path, content) => writeHeldFile(path, content),
  fileProblem: windowsFileProblem,
  fileModes: false,
  protectHome: (dir) => windowsAcl.closeHome(dir),
  async protectFile(path) {
    const st = await lstat(path).catch(() => null);
    return st?.isFile() ? await windowsAcl.closeFile(path, st) : null;
  },
  async makePrivateFile(path, mode) {
    const release = await windowsAcl.make(path);
    try {
      const file = await open(path, release ? "r+" : "wx", mode);
      return { file, open: await windowsAcl.close(path, false, true) };
    } finally {
      release?.();
    }
  },
  // Without Bun's calls: the app's window asks for this too. A SID, as names of accounts are localized.
  async regainFolder(dir) {
    // A folder others work in is not the app's to change. One the user cannot look into may be such: it gets access for
    // them to the folder alone, not to what is in it, and the daemon looks whose it is.
    const names = await readdir(dir).catch(() => null);
    const own = ownFolder(dir, names ?? ["?"], homedir());
    if (names !== null && !own) return;
    // `icacls` would go on through what is in the folder, projects and files with another name elsewhere too (WIN-254).
    await powershell(REGAIN, 20_000, undefined, { ...process.env, GREMLIN_REGAIN: dir, GREMLIN_REGAIN_INHERIT: own ? "ObjectInherit,ContainerInherit" : "None" }).catch(() => {});
  },

  async lanCards(signal) {
    const cards = lanAddresses(await powershell(ADAPTERS, 20_000, signal));
    return (_adapter, address) => cards.has(address);
  },

  // Without it git passes over files with a path longer than 260 characters, some commands without an error.
  gitOptions: ["-c", "core.longpaths=true"],
  openFilesHoldFolders: true,

  startShell: startGitBash,
  commandsUnavailable: () => (gitForWindows() ? null : GIT_MISSING_TEXT),
  prompt: { system: "Windows", shell: WINDOWS_SHELL_NOTE },
  keepTogether,
  program: windowsProgram,
  launch(name, args, env) {
    const start = launchInPath(name, args, env);
    // A script runs in cmd.exe, which looks for `node` in the current folder (the project) before PATH without this.
    return start && /\.(cmd|bat)$/i.test(start.command) ? { ...start, env: { NoDefaultCurrentDirectoryInExePath: "1" } } : start;
  },
  legacyData: false,
};

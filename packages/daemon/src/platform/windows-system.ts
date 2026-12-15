// Calls of Windows the installer, the updates and the `gremlin` command need (WIN-249): values of the user's part of the
// registry, the programs that run from a folder, a message without a window. Through bun:ffi, loaded on first use: only
// the daemon's executable calls it (windows-setup.ts).

type Pointer = number;
type Handle = bigint;
interface Native {
  RegCreateKeyExW(root: Handle, path: Pointer, reserved: number, cls: null, options: number, access: number, security: null, key: Pointer, disposition: null): number;
  RegQueryValueExW(key: Handle, name: Pointer, reserved: null, type: Pointer, data: Pointer | null, size: Pointer): number;
  RegSetValueExW(key: Handle, name: Pointer, reserved: number, type: number, data: Pointer, size: number): number;
  RegDeleteValueW(key: Handle, name: Pointer): number;
  RegCloseKey(key: Handle): number;
  SendMessageTimeoutW(window: Handle, message: number, w: Handle, l: Pointer, flags: number, timeout: number, result: null): Handle;
  MessageBoxW(window: null, text: Pointer, title: Pointer, kind: number): number;
  K32EnumProcesses(pids: Pointer, size: number, returned: Pointer): number;
  OpenProcess(access: number, inherit: number, pid: number): Handle;
  QueryFullProcessImageNameW(process: Handle, flags: number, path: Pointer, size: Pointer): number;
  CloseHandle(handle: Handle): number;
  ptr(view: Uint8Array): Pointer;
}

let native: Native | undefined;

function load(): Native {
  if (native) return native;
  const ffi = (process as unknown as { getBuiltinModule(name: string): { dlopen(file: string, symbols: object): { symbols: unknown }; ptr(view: Uint8Array): Pointer } | undefined }).getBuiltinModule("bun:ffi");
  if (!ffi) throw new Error("no bun:ffi here");
  // By full path: never a file of the folder the program was started in.
  const system = (name: string) => `${process.env.SystemRoot || "C:\\Windows"}\\System32\\${name}`;
  const registry = ffi.dlopen(system("advapi32.dll"), {
    RegCreateKeyExW: { args: ["u64", "ptr", "u32", "ptr", "u32", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    RegQueryValueExW: { args: ["u64", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    RegSetValueExW: { args: ["u64", "ptr", "u32", "u32", "ptr", "u32"], returns: "i32" },
    RegDeleteValueW: { args: ["u64", "ptr"], returns: "i32" },
    RegCloseKey: { args: ["u64"], returns: "i32" },
  }).symbols as Native;
  const user = ffi.dlopen(system("user32.dll"), {
    SendMessageTimeoutW: { args: ["u64", "u32", "u64", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    MessageBoxW: { args: ["ptr", "ptr", "ptr", "u32"], returns: "i32" },
  }).symbols as Native;
  const kernel = ffi.dlopen(system("kernel32.dll"), {
    K32EnumProcesses: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  }).symbols as Native;
  return (native = { ...registry, ...user, ...kernel, ptr: ffi.ptr });
}

const wide = (text: string) => new Uint8Array(Buffer.from(`${text}\0`, "utf16le"));
const CURRENT_USER = 0xffffffff80000001n;
const READ_WRITE = 0x20019 | 0x20006;
const NOT_FOUND = 2;
export const REG_SZ = 1;
export const REG_EXPAND_SZ = 2;

/** A text value of the registry with its type, as it is written there: no variable is put in. */
export interface RegistryText {
  type: typeof REG_SZ | typeof REG_EXPAND_SZ;
  text: string;
}

function withKey<T>(path: string, run: (n: Native, key: Handle) => T): T {
  const n = load();
  const key = new BigUint64Array(1);
  const code = n.RegCreateKeyExW(CURRENT_USER, n.ptr(wide(path)), 0, null, 0, READ_WRITE, null, n.ptr(new Uint8Array(key.buffer)), null);
  if (code !== 0) throw new Error(`the registry key ${path} cannot be opened (error ${code})`);
  try {
    return run(n, key[0]!);
  } finally {
    n.RegCloseKey(key[0]!);
  }
}

/** The value `name` of the user's key `path`; null when there is none. Throws for one that is no text. */
export function readUserValue(path: string, name: string): RegistryText | null {
  return withKey(path, (n, key) => {
    const type = new Uint32Array(1);
    const size = new Uint32Array(1);
    const at = (v: Uint32Array) => n.ptr(new Uint8Array(v.buffer));
    for (let tries = 0; tries < 5; tries++) {
      let code = n.RegQueryValueExW(key, n.ptr(wide(name)), null, at(type), null, at(size));
      if (code === NOT_FOUND) return null;
      // Two bytes more than it says: a pointer to an empty array is none.
      const data = new Uint8Array(size[0]! + 2);
      size[0] = data.length;
      if (code === 0) code = n.RegQueryValueExW(key, n.ptr(wide(name)), null, at(type), n.ptr(data), at(size));
      // 234: it grew meanwhile.
      if (code === 234) continue;
      if (code === NOT_FOUND) return null;
      if (code !== 0) throw new Error(`the registry value ${name} cannot be read (error ${code})`);
      if (type[0] !== REG_SZ && type[0] !== REG_EXPAND_SZ) throw new Error(`the registry value ${name} is of type ${type[0]}, not a text`);
      return { type: type[0] as RegistryText["type"], text: Buffer.from(data.buffer, 0, size[0]! & ~1).toString("utf16le").replace(/\0+$/, "") };
    }
    throw new Error(`the registry value ${name} keeps changing`);
  });
}

/** Writes the value; null removes it. */
export function writeUserValue(path: string, name: string, value: RegistryText | null): void {
  withKey(path, (n, key) => {
    const data = value && wide(value.text);
    const code = data ? n.RegSetValueExW(key, n.ptr(wide(name)), 0, value.type, n.ptr(data), data.length) : n.RegDeleteValueW(key, n.ptr(wide(name)));
    if (code !== 0 && !(value === null && code === NOT_FOUND)) throw new Error(`the registry value ${name} cannot be written (error ${code})`);
  });
}

/** Tells the running programs (Explorer first) that the user's variables changed: a terminal opened next has the new ones. */
export function environmentChanged(): void {
  const n = load();
  // HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG.
  n.SendMessageTimeoutW(0xffffn, 0x001a, 0n, n.ptr(wide("Environment")), 0x0002, 2000, null);
}

/** A message over all windows, for a helper that has none. Waits for OK. */
export function messageBox(title: string, text: string): void {
  const n = load();
  // MB_ICONWARNING, MB_SETFOREGROUND.
  n.MessageBoxW(null, n.ptr(wide(text)), n.ptr(wide(title)), 0x30 | 0x10000);
}

/** The programs that run now, each by the full path of its file; those the system tells nothing about are left out. */
export function runningPrograms(): { pid: number; path: string }[] {
  const n = load();
  const bytes = new Uint32Array(1);
  let pids = new Uint32Array(1024);
  for (;;) {
    if (!n.K32EnumProcesses(n.ptr(new Uint8Array(pids.buffer)), pids.byteLength, n.ptr(new Uint8Array(bytes.buffer)))) throw new Error("Windows did not list the running programs");
    if (bytes[0]! < pids.byteLength) break;
    pids = new Uint32Array(pids.length * 2);
  }
  const out: { pid: number; path: string }[] = [];
  const text = new Uint16Array(32 * 1024);
  for (const pid of pids.subarray(0, bytes[0]! / 4)) {
    // PROCESS_QUERY_LIMITED_INFORMATION: to look only.
    const handle = pid === 0 ? 0n : n.OpenProcess(0x1000, 0, pid);
    if (!handle) continue;
    const size = new Uint32Array([text.length]);
    if (n.QueryFullProcessImageNameW(handle, 0, n.ptr(new Uint8Array(text.buffer)), n.ptr(new Uint8Array(size.buffer)))) out.push({ pid, path: Buffer.from(text.buffer, 0, size[0]! * 2).toString("utf16le") });
    n.CloseHandle(handle);
  }
  return out;
}

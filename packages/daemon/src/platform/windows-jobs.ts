// Job Objects of Windows (WIN-247): everything a command starts stays in the command's job, also when it leaves the
// console or the process that started it ends, and the system ends all of it at once. A job closes with the last handle
// to it, which only the daemon has: when the daemon dies, however it dies, its commands end too.
//
// Through bun:ffi, loaded on first use: this module is also in the app's main process, which never calls it.
import type { ProcessJob } from "./types.ts";

type Pointer = number;
interface Kernel {
  CreateJobObjectW(attributes: null, name: null): Pointer | null;
  SetInformationJobObject(job: Pointer, kind: number, info: Pointer, size: number): number;
  QueryInformationJobObject(job: Pointer, kind: number, info: Pointer, size: number, returned: null): number;
  AssignProcessToJobObject(job: Pointer, process: Pointer): number;
  TerminateJobObject(job: Pointer, code: number): number;
  OpenProcess(access: number, inherit: number, pid: number): Pointer | null;
  CloseHandle(handle: Pointer): number;
}
interface IpHelper {
  GetExtendedTcpTable(table: Pointer | null, size: Pointer, order: number, family: number, kind: number, reserved: number): number;
}
interface Native extends Kernel, IpHelper {
  ptr(view: Uint8Array): Pointer;
}

let native: Native | undefined;

function load(): Native {
  if (native) return native;
  const ffi = (process as unknown as { getBuiltinModule(name: string): { dlopen(file: string, symbols: object): { symbols: unknown }; ptr(view: Uint8Array): Pointer } | undefined }).getBuiltinModule("bun:ffi");
  if (!ffi) throw new Error("no bun:ffi here");
  // Windows has kernel32 loaded already; the other one is named by its full path: neither can be a file of the project.
  const kernel = ffi.dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
    QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  }).symbols as Kernel;
  const ip = ffi.dlopen(`${process.env.SystemRoot || "C:\\Windows"}\\System32\\iphlpapi.dll`, {
    GetExtendedTcpTable: { args: ["ptr", "ptr", "i32", "u32", "i32", "u32"], returns: "u32" },
  }).symbols as IpHelper;
  return (native = { ...kernel, ...ip, ptr: ffi.ptr });
}

const EXTENDED_LIMIT = 9;
const EXTENDED_LIMIT_SIZE = 144;
const LIMIT_FLAGS_AT = 16;
const KILL_ON_JOB_CLOSE = 0x2000;
const PID_LIST = 3;
/** PROCESS_SET_QUOTA and PROCESS_TERMINATE, what a job needs. */
const FOR_JOB = 0x0100 | 0x0001;

/** The pids of a `JOBOBJECT_BASIC_PROCESS_ID_LIST`, and how many the job has in all. */
export function jobPids(list: Uint8Array): { total: number; pids: number[] } {
  const v = new DataView(list.buffer, list.byteOffset, list.byteLength);
  const count = Math.min(v.getUint32(4, true), Math.floor((list.length - 8) / 8));
  return { total: v.getUint32(0, true), pids: Array.from({ length: count }, (_, i) => Number(v.getBigUint64(8 + i * 8, true))) };
}

const IPV4 = 2;
const IPV6 = 23;
/** `TCP_TABLE_OWNER_PID_LISTENER`: the rows are the listeners, each with its process. */
const LISTENERS = 3;

/** The processes that listen on `port`, from a table of `GetExtendedTcpTable`: rows of IPv4 or IPv6. */
export function tableListeners(table: Uint8Array, family: typeof IPV4 | typeof IPV6, port: number): number[] {
  const v = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const row = family === IPV4 ? { size: 24, port: 8, pid: 20 } : { size: 56, port: 20, pid: 52 };
  const count = Math.min(v.getUint32(0, true), Math.floor((table.length - 4) / row.size));
  const out: number[] = [];
  for (let at = 4, i = 0; i < count; i++, at += row.size) {
    // The port is in network order in the low half.
    if (v.getUint16(at + row.port, false) === port) out.push(v.getUint32(at + row.pid, true));
  }
  return out;
}

/** The processes that listen on TCP `port` of any address of this computer; null when the system did not tell. */
export function portListeners(port: number): number[] | null {
  try {
    const n = load();
    const out: number[] = [];
    for (const family of [IPV4, IPV6] as const) {
      const size = new Uint32Array([16 * 1024]);
      for (let tries = 0; ; tries++) {
        const table = new Uint8Array(size[0]!);
        const code = n.GetExtendedTcpTable(n.ptr(table), n.ptr(new Uint8Array(size.buffer)), 0, family, LISTENERS, 0);
        if (code === 0) {
          out.push(...tableListeners(table, family, port));
          break;
        }
        // 122: the table grew; `size` says what it needs now.
        if (code !== 122 || tries > 5) return null;
        size[0] = size[0]! + 4096;
      }
    }
    return out;
  } catch {
    return null;
  }
}

class Job implements ProcessJob {
  private handle: Pointer | null;
  constructor(handle: Pointer) {
    this.handle = handle;
  }

  /** The processes in it now; null when it is closed or the system did not tell. */
  private pids(): number[] | null {
    if (this.handle === null) return null;
    const n = load();
    for (let room = 256; room <= 64 * 1024; room *= 4) {
      const list = new Uint8Array(8 + room * 8);
      // It also fails when the list is too short: then it holds a part of it.
      const ok = n.QueryInformationJobObject(this.handle, PID_LIST, n.ptr(list), list.length, null) !== 0;
      const { total, pids } = jobPids(list);
      if (ok && pids.length >= total) return pids;
      if (!ok && total === 0) return null;
    }
    return null;
  }

  add(pid: number): boolean {
    if (this.handle === null) return false;
    const n = load();
    const process = n.OpenProcess(FOR_JOB, 0, pid);
    if (!process) return false;
    const ok = n.AssignProcessToJobObject(this.handle, process) !== 0;
    n.CloseHandle(process);
    return ok;
  }

  alive(): boolean {
    return this.handle !== null && this.pids()?.length !== 0;
  }

  listens(port: number): boolean | null {
    const listeners = portListeners(port);
    const own = this.pids();
    if (!listeners || !own) return null;
    return listeners.length > 0 && listeners.every((pid) => own.includes(pid));
  }

  kill(): void {
    if (this.handle !== null) load().TerminateJobObject(this.handle, 1);
  }

  close(): void {
    const handle = this.handle;
    this.handle = null;
    if (handle !== null) load().CloseHandle(handle);
  }
}

/** A new job with nothing in it; its processes end with its handle, unless it `outlives` it. Throws when the system gives none. */
export function createJob({ outlives = false }: { outlives?: boolean } = {}): ProcessJob & { add(pid: number): boolean } {
  const n = load();
  const handle = n.CreateJobObjectW(null, null);
  if (!handle) throw new Error("Windows gave no job object");
  // No BREAKAWAY flag: a process of the job cannot start another one outside it.
  if (outlives) return new Job(handle);
  const limits = new Uint8Array(EXTENDED_LIMIT_SIZE);
  new DataView(limits.buffer).setUint32(LIMIT_FLAGS_AT, KILL_ON_JOB_CLOSE, true);
  if (!n.SetInformationJobObject(handle, EXTENDED_LIMIT, n.ptr(limits), limits.length)) {
    n.CloseHandle(handle);
    throw new Error("Windows did not take the limits of a job object");
  }
  return new Job(handle);
}

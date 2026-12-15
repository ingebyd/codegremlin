// Model servers on the local network (CONN-252, SPEC 4.2): asks the known ports on the computers of this computer's own
// private IPv4 networks. Runs only when the user asks for it. What answers is an unknown device: no key is sent, no
// redirect followed, its answers are size and time limited (`detectServer`), and nothing it wrote is passed on: a
// found server is its address, one of our own program names and a count of models.
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { DISCOVERY_PORTS, detectServer, type DiscoverOptions } from "./discovery.ts";
import { platform, type OnLanCard } from "./platform/index.ts";
import type { DiscoveredServer, LanScan } from "./protocol.ts";

/** Most addresses asked in one network: a larger one is asked only around the Mac's own address. */
export const MAX_NETWORK_ADDRESSES = 256;
/** Addresses asked at once (each on every known port). */
const PARALLEL = 16;
const CONNECT_TIMEOUT_MS = 600;
const PROGRESS_MS = 250;

/** One address of `os.networkInterfaces()`, as much as the scan needs. */
export interface InterfaceAddress {
  address: string;
  netmask: string;
  family: string | number;
  internal: boolean;
}
export type Interfaces = Record<string, InterfaceAddress[] | undefined>;

export interface LanTargets {
  /** The networks asked, `192.168.1.0/24`. */
  networks: string[];
  addresses: string[];
  /** The Mac's own addresses in them. */
  own: string[];
}

const toInt = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const toIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** 10/8, 172.16/12, 192.168/16. A self-assigned 169.254 address means there is no network to look at. */
const isPrivate = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

/**
 * What a scan asks: the addresses of the private IPv4 networks of the Mac's Ethernet and Wi-Fi interfaces, without the
 * Mac's own. VPN and tunnel interfaces and the bridges of virtual machines are left out: `onCard` tells them apart, each
 * system by its own means (`HostPlatform.lanCards`).
 */
export function lanTargets(interfaces: Interfaces, onCard: OnLanCard): LanTargets {
  const mine = new Set(Object.values(interfaces).flatMap((list) => (list ?? []).map((a) => a.address)));
  /** By the real network (its first address and size): two addresses of the Mac in a large one are one network. */
  const networks = new Map<string, string>();
  const addresses = new Set<string>();
  const own: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const a of list ?? []) {
      if (a.internal || (a.family !== "IPv4" && a.family !== 4) || !isPrivate(a.address) || !onCard(name, a.address)) continue;
      const size = 2 ** 32 - toInt(a.netmask);
      // A /32 has nobody else in it, and a broken mask is no network.
      if (!(size >= 2) || !Number.isInteger(Math.log2(size))) continue;
      const ip = toInt(a.address);
      const first = ip - (ip % size);
      own.push(a.address);
      const network = `${first}/${size}`;
      if (networks.has(network)) continue;
      const asked = Math.min(size, MAX_NETWORK_ADDRESSES);
      const from = ip - (ip % asked);
      networks.set(network, `${toIp(from)}/${32 - Math.log2(asked)}`);
      for (let n = from; n < from + asked; n++) {
        // Not the network's own address and its broadcast address; a /31 link has neither.
        if (size > 2 && (n === first || n === first + size - 1)) continue;
        if (!mine.has(toIp(n))) addresses.add(toIp(n));
      }
    }
  }
  return { networks: [...networks.values()], addresses: [...addresses], own };
}

/**
 * The address of this Mac that traffic to `host` would leave from, null when there is no way to it. A UDP socket is only
 * connected, which looks the route up: no packet is sent.
 */
export function sourceOf(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const end = (address: string | null) => {
      socket.close();
      resolve(address);
    };
    socket.once("error", () => end(null));
    socket.connect(9, host, () => end(socket.address().address));
  });
}

/** Something listens on `host:port` (a TCP connection opens; nothing is sent). */
export function isOpen(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const socket = connect({ host, port });
    const end = (open: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(open);
    };
    const onAbort = () => end(false);
    const timer = setTimeout(onAbort, timeoutMs);
    signal?.addEventListener("abort", onAbort);
    socket.once("connect", () => end(true));
    // Stays for good: a destroyed socket may still report.
    socket.on("error", () => end(false));
  });
}

export interface LanScanOptions {
  /** Cancels the scan: it ends at once with what it has found. */
  signal?: AbortSignal;
  /** The scan so far: at the start, several times a second and for every found server. */
  onProgress?: (scan: LanScan) => void;
  /** Default: the Mac's own. */
  interfaces?: Interfaces;
  /** Default: the system's (`HostPlatform.lanCards`). */
  lanCards?: (signal?: AbortSignal) => OnLanCard | Promise<OnLanCard>;
  ports?: readonly number[];
  /** Tests replace these three, so no test asks a real network. */
  sourceOf?: typeof sourceOf;
  isOpen?: typeof isOpen;
  detect?: (host: string, port: number, opts: DiscoverOptions) => Promise<DiscoveredServer | "silent" | null>;
}

export async function scanLan(opts: LanScanOptions = {}): Promise<LanScan> {
  const { signal, onProgress } = opts;
  const ports = opts.ports ?? DISCOVERY_PORTS;
  const open = opts.isOpen ?? isOpen;
  const detect = opts.detect ?? detectServer;
  const route = opts.sourceOf ?? sourceOf;
  let onCard = (opts.lanCards ?? platform.lanCards)(signal);
  if (onCard instanceof Promise) {
    // Asking the system takes a moment: the search shows as running meanwhile.
    const nothing: LanScan = { state: "running", checked: 0, total: 0, networks: [], servers: [] };
    onProgress?.(nothing);
    try {
      onCard = await onCard;
    } catch (err) {
      if (signal?.aborted) return { ...nothing, state: "cancelled" };
      throw err;
    }
  }
  const { networks, addresses, own } = lanTargets(opts.interfaces ?? (networkInterfaces() as Interfaces), onCard);
  const found: { at: number; server: DiscoveredServer }[] = [];
  let checked = 0;
  let next = 0;
  let toldAt = 0;
  const now = (state: LanScan["state"]): LanScan => ({
    state,
    checked,
    total: addresses.length,
    networks,
    servers: [...found].sort((a, b) => a.at - b.at || a.server.port - b.server.port).map((f) => f.server),
  });
  const tell = () => {
    if (signal?.aborted) return;
    toldAt = Date.now();
    onProgress?.(now("running"));
  };
  const ask = async (address: string, port: number) => {
    if (!(await open(address, port, CONNECT_TIMEOUT_MS, signal)) || signal?.aborted) return;
    const server = await detect(address, port, { signal });
    if (!server || server === "silent" || signal?.aborted) return;
    // Only the fields we know, at the address we asked.
    found.push({
      at: toInt(address),
      server: {
        url: `http://${address}:${port}/v1`,
        port,
        type: server.type,
        server: server.server,
        ...(server.modelCount !== undefined ? { modelCount: server.modelCount } : {}),
        ...(server.authRequired ? { authRequired: true } : {}),
      },
    });
    tell();
  };
  const worker = async () => {
    while (next < addresses.length && !signal?.aborted) {
      const address = addresses[next++]!;
      // A VPN may have taken over a part of the network: what would leave through it is not asked.
      const source = await route(address).catch(() => null);
      if (source !== null && own.includes(source)) await Promise.all(ports.map((port) => ask(address, port)));
      if (signal?.aborted) return;
      checked++;
      if (Date.now() - toldAt >= PROGRESS_MS) tell();
    }
  };
  tell();
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return now(signal?.aborted ? "cancelled" : "done");
}

// WIN-245: the Windows side that can be checked anywhere: which adapters are Wi-Fi and cable, moving a file another
// program holds, the stop channel (here on a Unix socket, a named pipe on Windows), and the search's targets.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCompiled } from "../compiled.ts";
import { lanTargets, scanLan, type InterfaceAddress, type Interfaces } from "../lan-scan.ts";
import type { LanScan } from "../protocol.ts";
import { requestStop, serveStop } from "./stop-channel.ts";
import { lanAddresses, replaceHeldFile, replaceHeldFileSync, windows } from "./windows.ts";

const CABLE = 6;
const WIFI = 71;
/** What the PowerShell query prints, as on a tablet with Wi-Fi and a VPN whose driver poses as a cable. */
const adapter = (index: number, hardware: boolean, type: number, mac: string, medium = 0) => ({ index, hardware, type, medium, mac });
const query = (adapters: ReturnType<typeof adapter>[], addresses: [number, string][]) =>
  JSON.stringify({ adapters, addresses: addresses.map(([index, address]) => ({ index, address })) });
const found = (...args: Parameters<typeof query>) => [...lanAddresses(query(...args))];

describe("lanAddresses: the addresses on Wi-Fi and cable adapters", () => {
  test("Wi-Fi and cable; not a VPN that poses as a cable, loopback (no adapter) or an address of an adapter not listed", () => {
    expect(
      found(
        [adapter(12, true, WIFI, "AA-00-00-00-00-01", 9), adapter(5, true, CABLE, "AA-00-00-00-00-02", 14), adapter(11, false, CABLE, "6A-00-00-00-00-03", 14)],
        [[12, "192.168.50.10"], [5, "10.1.2.3"], [11, "10.8.0.2"], [1, "127.0.0.1"], [16, "169.254.1.1"]],
      ),
    ).toEqual(["192.168.50.10", "10.1.2.3"]);
  });

  test("not a tunnel, PPP, a mobile modem or Bluetooth, even when it is a device", () => {
    const types = [53, 131, 23, 243, 244];
    expect(found([...types.map((t, i) => adapter(i + 1, true, t, "")), adapter(9, true, CABLE, "AA-00-00-00-00-09", 10)], [...types.map((_, i): [number, string] => [i + 1, `10.0.${i}.1`]), [9, "10.9.0.1"]])).toEqual([]);
  });

  test("Hyper-V, WSL and Docker networks are left out; the adapter of an external switch counts as its card", () => {
    expect(
      found(
        [adapter(3, true, CABLE, "AA-00-00-00-00-01", 14), adapter(20, false, CABLE, "AA-00-00-00-00-01"), adapter(21, false, CABLE, "00-15-5D-00-00-01"), adapter(22, false, CABLE, "00-15-5D-00-00-02")],
        [[20, "192.168.50.10"], [21, "172.20.0.1"], [22, "172.28.0.1"]],
      ),
    ).toEqual(["192.168.50.10"]);
  });

  test("an address a VPN has too is left out: it does not tell whose network it is", () => {
    expect(found([adapter(1, true, WIFI, "AA-00-00-00-00-01", 9), adapter(2, false, CABLE, "6A-00-00-00-00-03")], [[1, "192.168.50.10"], [2, "192.168.50.10"], [1, "10.1.2.3"]])).toEqual(["10.1.2.3"]);
  });

  test("adapters without a MAC are never matched by it", () => {
    expect(found([adapter(1, true, WIFI, ""), adapter(2, false, CABLE, "")], [[1, "192.168.50.10"], [2, "10.8.0.2"]])).toEqual(["192.168.50.10"]);
  });
});

describe("the search on Windows interfaces", () => {
  const v4 = (address: string, netmask = "255.255.255.0", internal = false): InterfaceAddress => ({ address, netmask, family: "IPv4", internal });
  // Names are localized, and Bun garbles the ones that are not ASCII: they decide nothing.
  const interfaces: Interfaces = {
    "\u00d0\u0091\u00d0\u00b5\u00d1\u0081": [v4("192.168.50.10")],
    Ethernet: [v4("10.8.0.2")],
    "vEthernet (WSL)": [v4("172.20.0.1", "255.255.240.0")],
    "Loopback Pseudo-Interface 1": [v4("127.0.0.1", "255.0.0.0", true)],
  };
  const cards = lanAddresses(query([adapter(12, true, WIFI, "AA-00-00-00-00-01", 9), adapter(11, false, CABLE, "6A-00-00-00-00-03", 14)], [[12, "192.168.50.10"], [11, "10.8.0.2"]]));
  const onCard = (_name: string, address: string) => cards.has(address);

  test("only the network of the card, whatever the adapters are called", () => {
    expect(lanTargets(interfaces, onCard)).toMatchObject({ networks: ["192.168.50.0/24"], own: ["192.168.50.10"] });
  });

  test("shows as running while the system is asked", async () => {
    const seen: LanScan[] = [];
    const result = await scanLan({ interfaces, lanCards: async () => onCard, sourceOf: async () => "192.168.50.10", isOpen: async () => false, onProgress: (s) => seen.push(s) });
    expect(seen[0]).toEqual({ state: "running", checked: 0, total: 0, networks: [], servers: [] });
    expect(result).toMatchObject({ state: "done", checked: 253, networks: ["192.168.50.0/24"] });
  });

  test("cancelled while the system is asked: ends as cancelled; a system that cannot answer is an error, nothing is asked", async () => {
    const run = new AbortController();
    const asked: string[] = [];
    const rest = { interfaces, isOpen: async (host: string) => (asked.push(host), false), signal: run.signal };
    await expect(scanLan({ ...rest, lanCards: () => Promise.reject(new Error("no PowerShell")) })).rejects.toThrow("no PowerShell");
    const scan = scanLan({ ...rest, lanCards: (signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted")))) });
    run.abort();
    expect(await scan).toMatchObject({ state: "cancelled", checked: 0 });
    expect(asked).toEqual([]);
  });
});

describe("replaceHeldFile", () => {
  const held = (code: string) => Object.assign(new Error(code), { code });

  test("a file held for a moment is moved once it is free", async () => {
    let tries = 0;
    await replaceHeldFile("a", "b", async () => {
      if (++tries < 3) throw held("EPERM");
    });
    expect(tries).toBe(3);
  });

  test("the same without a promise", () => {
    let tries = 0;
    replaceHeldFileSync("a", "b", () => {
      if (++tries < 3) throw held("EBUSY");
    });
    expect(tries).toBe(3);
    const never = () => {
      throw held("EPERM");
    };
    expect(() => replaceHeldFileSync("a", "b", never, 50)).toThrow("EPERM");
  });

  test("held for good: the error; another error at once", async () => {
    await expect(replaceHeldFile("a", "b", () => Promise.reject(held("EBUSY")), 50)).rejects.toThrow("EBUSY");
    let tries = 0;
    await expect(replaceHeldFile("a", "b", () => (tries++, Promise.reject(held("ENOENT"))))).rejects.toThrow("ENOENT");
    expect(tries).toBe(1);
  });
});

describe("the stop channel", () => {
  let dir: string;
  let path: string;
  let server: Server | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "stop-"));
    path = join(dir, "s");
  });
  afterEach(async () => {
    server?.close();
    server = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  test("a request with the daemon's token stops it; another token or pid does not", async () => {
    let stops = 0;
    server = await serveStop(path, "token", 42, () => stops++);
    expect(await requestStop(path, "other", 42)).toBe(false);
    expect(await requestStop(path, "token", 43)).toBe(false);
    expect(stops).toBe(0);
    expect(await requestStop(path, "token", 42)).toBe(true);
    expect(stops).toBe(1);
  });

  test("nobody listens, or the listener does not answer: not asked", async () => {
    expect(await requestStop(path, "token", 42)).toBe(false);
    const { createServer } = await import("node:net");
    const mute = createServer(() => {});
    await new Promise<void>((r) => mute.listen(path, r));
    expect(await requestStop(path, "token", 42, 50)).toBe(false);
    mute.close();
  });
});

test("nothing claims that file modes protect a file", () => {
  expect(windows.fileModes).toBe(false);
});

test("isCompiled: modules of the compiled daemon on macOS and Windows, not of the sources", () => {
  expect(isCompiled("file:///$bunfs/root/code-gremlin-daemon")).toBe(true);
  expect(isCompiled("file:///B:/%7EBUN/root/code-gremlin-daemon.exe")).toBe(true);
  expect(isCompiled("file:///B:/~BUN/root/code-gremlin-daemon.exe")).toBe(true);
  expect(isCompiled(import.meta.url)).toBe(false);
  expect(isCompiled("file:///C:/work/BUN/root/x.ts")).toBe(false);
});

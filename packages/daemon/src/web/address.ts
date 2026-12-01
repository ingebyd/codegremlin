// Which IP addresses `web_fetch` must not reach without the user's word (WEB-135, layer 5 «SSRF»): anything that is not
// a public unicast address. IPv4-mapped, NAT64 and 6to4 IPv6 addresses are judged by the IPv4 address they carry.
import { isIP } from "node:net";

/** Why an address is not public, or null when it is. */
export type AddressKind = "loopback" | "private" | "link-local" | "unspecified" | "multicast" | "reserved" | null;

function v4Bytes(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function v4Kind(b: number[]): AddressKind {
  const [a, c] = [b[0]!, b[1]!];
  if (a === 0) return "unspecified"; // 0.0.0.0/8 ("this network"; 0.0.0.0 reaches the local host)
  if (a === 127) return "loopback";
  if (a === 10) return "private";
  if (a === 172 && c >= 16 && c <= 31) return "private";
  if (a === 192 && c === 168) return "private";
  if (a === 100 && c >= 64 && c <= 127) return "private"; // carrier-grade NAT, 100.64.0.0/10
  if (a === 169 && c === 254) return "link-local"; // cloud metadata (169.254.169.254) lives here
  if (a === 192 && c === 0 && b[2] === 0) return "reserved"; // 192.0.0.0/24, protocol assignments
  if (a === 192 && c === 0 && b[2] === 2) return "reserved"; // TEST-NET-1
  if (a === 198 && (c === 18 || c === 19)) return "private"; // benchmarking 198.18.0.0/15
  if (a === 198 && c === 51 && b[2] === 100) return "reserved"; // TEST-NET-2
  if (a === 203 && c === 0 && b[2] === 113) return "reserved"; // TEST-NET-3
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved"; // 240.0.0.0/4 and the broadcast address
  return null;
}

/** The 16 bytes of an IPv6 address (an embedded IPv4 tail included), or null. */
function v6Bytes(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  if (text.slice(lastColon + 1).includes(".")) {
    const v4 = v4Bytes(text.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  const out: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 0xff);
  }
  if (tail.length === 4) out.splice(12, 4, ...tail);
  return out.length === 16 ? out : null;
}

function v6Kind(b: number[]): AddressKind {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 16)) return "unspecified";
  if (zero(0, 15) && b[15] === 1) return "loopback";
  // IPv4-mapped ::ffff:a.b.c.d and the old IPv4-compatible ::a.b.c.d.
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4Kind(b.slice(12));
  if (zero(0, 12)) return v4Kind(b.slice(12));
  // NAT64 64:ff9b::/96 (and the local-use 64:ff9b:1::/48) carries an IPv4 address in its last 32 bits.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    // The well-known prefix 64:ff9b::/96 is judged by its IPv4 address; the rest of that /32 (the local-use
    // 64:ff9b:1::/48 included) is not public.
    return zero(4, 12) ? v4Kind(b.slice(12)) : "private";
  }
  // 6to4 2002::/16 carries one in bits 16..48.
  if (b[0] === 0x20 && b[1] === 0x02) return v4Kind(b.slice(2, 6));
  if ((b[0]! & 0xfe) === 0xfc) return "private"; // unique local fc00::/7
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return "link-local"; // fe80::/10
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return "private"; // site-local fec0::/10 (deprecated)
  if (b[0] === 0xff) return "multicast";
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return "reserved"; // documentation 2001:db8::/32
  if (b[0] === 0x3f && (b[1]! & 0xf0) === 0xf0) return "reserved"; // documentation 3fff::/20
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return "reserved"; // Teredo 2001::/32 (tunnels to any IPv4)
  // Only global unicast 2000::/3 is public; any other space is not (fail closed).
  if ((b[0]! & 0xe0) !== 0x20) return "reserved";
  return null;
}

/** Why `ip` is not a public address (null: it is). Not an IP address at all: `reserved`. */
export function addressKind(ip: string): AddressKind {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const family = isIP(bare.split("%")[0]!);
  if (family === 4) return v4Kind(v4Bytes(bare)!);
  if (family === 6) {
    const b = v6Bytes(bare);
    return b ? v6Kind(b) : "reserved";
  }
  return "reserved";
}

/**
 * A host name that always means this machine in Chromium, whatever DNS says: `localhost` and `*.localhost` (RFC 6761).
 * Narrower than `isLocalName` on purpose (BRW-164): this one grants trust, so it leaves out resolver-dependent aliases
 * such as `ip6-localhost` or `localhost.localdomain`, which may point elsewhere.
 */
export function isLoopbackName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return h === "localhost" || h.endsWith(".localhost");
}

/** A host name that may mean this machine (aliases included): to block in SSRF checks, never to trust. */
export function isLocalName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain" || h === "ip6-localhost" || h === "ip6-loopback";
}

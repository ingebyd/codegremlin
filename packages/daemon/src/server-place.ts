// Where a model server stands, judged by the address of its URL alone (CONN-252): this Mac, the local network or
// the internet. Pure, without Node modules: the daemon, the CLI and the app's connection form share it.
// Not the same as a connection's `kind` (`kindOf`): a "local" server may stand on another computer, and what must not
// leave this Mac (a review without `--connection`, a `localOnly` session) asks `onThisMac`, never `kind` alone.

/** `mac`: a loopback address; `network`: a private or link-local address, or a `*.local` name; `internet`: any other. */
export type ServerPlace = "mac" | "network" | "internet";

function parse(url: string): URL | null {
  try {
    return new URL(url.trim());
  } catch {
    return null;
  }
}

function v4Place(a: number, b: number): ServerPlace {
  if (a === 127) return "mac";
  // 10/8, 172.16/12, 192.168/16, 169.254/16. Not 100.64/10: that is a provider's NAT or a VPN.
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return "network";
  return "internet";
}

/** The place of a URL's server; null when it is not a URL. The URL parser has already made the host canonical. */
export function placeOf(url: string): ServerPlace | null {
  const u = parse(url);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  if (host === "localhost") return "mac";
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) return v4Place(Number(v4[1]), Number(v4[2]));
  if (host.startsWith("[")) {
    const ip = host.slice(1, -1);
    if (ip === "::1") return "mac";
    const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(ip);
    if (mapped) {
      const top = parseInt(mapped[1]!, 16);
      return v4Place(top >> 8, top & 0xff);
    }
    const first = parseInt(ip.split(":")[0] || "0", 16);
    // Unique local fc00::/7 and link-local fe80::/10.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 ? "network" : "internet";
  }
  return /[^.]\.local\.?$/.test(host) ? "network" : "internet";
}

/**
 * What is sent to this connection stays on this Mac: a loopback address, and not one the user marked as cloud (a
 * tunnel to a provider). An OpenAI-compatible server the user did not mark (no `ownKind`) counts by its address alone
 * (REL-253): a daemon before protocol 61 lists one at an IPv4-mapped loopback address (`[::ffff:127.0.0.1]`) as cloud.
 */
export function onThisMac(c: { kind: string; url?: string; type?: string; ownKind?: string }): boolean {
  if (placeOf(c.url ?? "") !== "mac") return false;
  return c.kind === "local" || (c.type === "openai-compatible" && c.ownKind === undefined);
}

/** `0.0.0.0` or `[::]`: "every address of this computer" where a server listens, no address to connect to. */
export function isWildcardUrl(url: string): boolean {
  const host = parse(url)?.hostname;
  return host === "0.0.0.0" || host === "[::]";
}

/** The URL with a wildcard host made `127.0.0.1`; any other text as it is. */
export function connectableUrl(url: string): string {
  if (!isWildcardUrl(url)) return url;
  const u = new URL(url.trim());
  u.hostname = "127.0.0.1";
  return u.toString().replace(/\/+$/, "");
}

/** Prompts and code go over a network unencrypted: plain `http` to a server outside this Mac. */
export function isUnencrypted(url: string): boolean {
  return parse(url)?.protocol === "http:" && !isWildcardUrl(url) && placeOf(url) !== "mac";
}

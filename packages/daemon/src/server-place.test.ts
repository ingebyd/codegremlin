// CONN-252: where a server stands by its address, what counts as "on this Mac", and `0.0.0.0` typed as an address.
import { describe, expect, test } from "bun:test";
import { applyInput, isOnThisMac, kindOf, parseConnections, type ConnectionConfig } from "./connections.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { connectableUrl, isUnencrypted, isWildcardUrl, onThisMac, placeOf } from "./server-place.ts";

const MAC = ["127.0.0.1", "127.8.9.1", "localhost", "LOCALHOST", "[::1]", "[::ffff:127.0.0.1]"];
const NETWORK = ["10.0.0.5", "172.16.0.1", "172.31.255.1", "192.168.1.5", "169.254.10.1", "[fd00::5]", "[fc12:3::1]", "[fe80::1]", "[febf::1]", "[::ffff:192.168.1.5]", "box.local", "My-Mac.local", "box.local."];
const INTERNET = ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.1.1", "100.64.0.1", "11.0.0.1", "[2001:4860::1]", "[fec0::1]", "[::ffff:8.8.8.8]", "api.example.com", "local", "box.local.example.com", "127.0.0.1.example.com", "10.0.0.5.example.com", "box"];

describe("placeOf", () => {
  for (const [place, hosts] of [["mac", MAC], ["network", NETWORK], ["internet", INTERNET]] as const) {
    test(`${place}: ${hosts.join(", ")}`, () => {
      for (const host of hosts) expect([host, placeOf(`http://${host}:8080/v1`)]).toEqual([host, place]);
    });
  }
  test("an address written another way is judged by what it means; no URL: null", () => {
    expect(placeOf("http://2130706433/v1")).toBe("mac");
    expect(placeOf("http://0xc0.0xa8.1.5/v1")).toBe("network");
    expect(placeOf("http://user@192.168.1.5@evil.example/v1")).toBe("internet");
    expect(placeOf("not a url")).toBeNull();
  });
});

describe("kind by address and isOnThisMac", () => {
  const at = (url: string, more: Partial<ConnectionConfig> = {}): ConnectionConfig => ({ id: "a", type: "openai-compatible", url, ...more });
  test("an OpenAI-compatible server: local on this Mac and on the local network, else cloud; the user's kind wins", () => {
    for (const host of [...MAC, ...NETWORK]) expect(kindOf(at(`http://${host}:1/v1`))).toBe("local");
    for (const host of INTERNET) expect(kindOf(at(`http://${host}:1/v1`))).toBe("cloud");
    expect(kindOf(at("http://192.168.1.5/v1", { kind: "cloud" }))).toBe("cloud");
    expect(kindOf(at("https://api.example.com/v1", { kind: "local" }))).toBe("local");
  });
  test("on this Mac: only a loopback address, whatever the type or a kind `local` say; a loopback one made cloud is not", () => {
    expect(isOnThisMac(at("http://127.0.0.1:8080/v1"))).toBe(true);
    expect(isOnThisMac(at("http://localhost:1234/v1", { type: "lmstudio" }))).toBe(true);
    expect(isOnThisMac(at("http://192.168.1.5:1234/v1", { type: "lmstudio" }))).toBe(false);
    expect(isOnThisMac(at("http://192.168.1.5/v1", { kind: "local" }))).toBe(false);
    expect(isOnThisMac(at("https://api.example.com/v1", { kind: "local" }))).toBe(false);
    expect(isOnThisMac(at("http://127.0.0.1:8080/v1", { kind: "cloud" }))).toBe(false);
    expect(isOnThisMac({ id: "a", type: "anthropic" })).toBe(false);
    expect(isOnThisMac(undefined)).toBe(false);
  });
});

describe("0.0.0.0 and [::]", () => {
  test("become 127.0.0.1, other text stays as it is", () => {
    expect(connectableUrl("http://0.0.0.0:8080/v1")).toBe("http://127.0.0.1:8080/v1");
    expect(connectableUrl("http://[::]:8080/v1/")).toBe("http://127.0.0.1:8080/v1");
    expect(connectableUrl("http://0.0.0.0")).toBe("http://127.0.0.1");
    for (const same of ["http://192.168.1.5:8080/v1", "http://[::1]/v1", "0.0.0.0", "", "http://"]) expect(connectableUrl(same)).toBe(same);
    expect(isWildcardUrl("http://10.0.0.0/v1")).toBe(false);
  });
  test("in a connection from a client, in config.json and in GREMLIN_LLM_URL", () => {
    const saved = applyInput({ id: "a" }, { type: "openai-compatible", url: "http://0.0.0.0:8080/v1", kind: "cloud" });
    expect(saved.url).toBe("http://127.0.0.1:8080/v1");
    // The same address typed the old way is no other server: the kind stays.
    expect(applyInput(saved, { url: "http://0.0.0.0:8080/v1" }).kind).toBe("cloud");
    expect(parseConnections({ connections: [{ id: "a", url: "http://[::]:8080/v1" }] }, "x").connections[0]!.url).toBe("http://127.0.0.1:8080/v1");
    const registry = ConnectionRegistry.inMemory({ llmUrl: "http://0.0.0.0:9931/v1" });
    expect(registry.get("local")).toMatchObject({ type: "llama.app", url: "http://127.0.0.1:9931/v1" });
    expect(isOnThisMac(registry.get("local"))).toBe(true);
  });
});

test("isUnencrypted: plain http outside this Mac", () => {
  for (const url of ["http://192.168.1.5:1234/v1", "http://box.local/v1", "http://api.example.com/v1"]) expect(isUnencrypted(url)).toBe(true);
  for (const url of ["http://127.0.0.1:1234/v1", "http://0.0.0.0:1234/v1", "https://192.168.1.5/v1", "", "http://"]) expect(isUnencrypted(url)).toBe(false);
});

describe("onThisMac (REL-253)", () => {
  const mapped = "http://[::ffff:127.0.0.1]:1234/v1";
  test("an unmarked OpenAI-compatible server at an IPv4-mapped loopback address is on this Mac whatever kind is listed", () => {
    // A daemon before protocol 61 lists it as cloud.
    expect(onThisMac({ kind: "cloud", type: "openai-compatible", url: mapped })).toBe(true);
    expect(onThisMac({ kind: "local", type: "openai-compatible", url: mapped })).toBe(true);
  });
  test("the user's own kind cloud still opts in, and a provider's tunnel stays cloud", () => {
    expect(onThisMac({ kind: "cloud", type: "openai-compatible", ownKind: "cloud", url: mapped })).toBe(false);
    expect(onThisMac({ kind: "cloud", type: "openrouter", url: mapped })).toBe(false);
    expect(onThisMac({ kind: "cloud", type: "openai-compatible", url: "http://192.168.1.5:1234/v1" })).toBe(false);
  });
});

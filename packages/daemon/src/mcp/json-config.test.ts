// The settings MCP servers as one JSON text (MCP-182): reading with line numbers, placeholders of stored secrets,
// rename, delete, project access, connectors left out, one write. Fake secret values only.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonError } from "../errors.ts";
import { MemoryKeyStore } from "../keystore.ts";
import { parseServersJson, renderServersJson, secretPlaceholder } from "./json-config.ts";
import { JsonTextError, readJsonText } from "./json-text.ts";
import { entryKey } from "./config.ts";
import { McpRegistry, type McpRegistryChange } from "./registry.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(config: Record<string, unknown> = {}, projectOf?: (p: string) => Promise<string>) {
  const dir = await mkdtemp(join(tmpdir(), "gremlin-mcp-json-"));
  dirs.push(dir);
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify(config));
  const keys = new MemoryKeyStore();
  const { registry } = await McpRegistry.load({ path, keys, ...(projectOf ? { projectOf } : {}) });
  const changes: McpRegistryChange[] = [];
  registry.subscribe((c) => changes.push(c));
  const file = async () => JSON.parse(await readFile(path, "utf8")) as Record<string, any>;
  return { registry, keys, changes, file, path };
}

/** The error of a failed save: its params. */
async function failure(p: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(DaemonError);
    return { code: (err as DaemonError).code, ...(err as DaemonError).params };
  }
  throw new Error("did not fail");
}

const README = `{
  "mcpServers": {
    // From a server's README, with a comment and a trailing comma.
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "fake-token-1" },
    },
    "docs": { "url": "https://example.test/mcp" }
  }
}`;

describe("JSON text reader", () => {
  test("positions of members, comments and trailing commas", () => {
    const doc = readJsonText('{\n  "a": {\n    "b": [1, 2,],\n  }, // c\n  /* d */ "e": "x\\n"\n}');
    expect(doc.value).toEqual({ a: { b: [1, 2] }, e: "x\n" });
    expect(doc.at(["a", "b"])).toEqual({ line: 3, column: 5 });
    expect(doc.at(["e"])).toEqual({ line: 5, column: 11 });
    expect(doc.at(["a", "missing"])).toEqual({ line: 2, column: 3 });
  });

  test("errors name line, column and what was found", () => {
    const err = (text: string) => {
      try {
        readJsonText(text);
      } catch (e) {
        return e as JsonTextError;
      }
      throw new Error("no error");
    };
    expect(err('{\n  "a": 1\n  "b": 2\n}')).toMatchObject({ reason: "syntax", pos: { line: 3, column: 3 }, token: '"' });
    expect(err('{\n  "a": 1,\n  "a": 2\n}')).toMatchObject({ reason: "duplicate", pos: { line: 3, column: 3 }, token: "a" });
    expect(err('{\n  "a": [1')).toMatchObject({ reason: "end", pos: { line: 2, column: 10 } });
    expect(err('{\n  "a": "open\n}')).toMatchObject({ reason: "syntax", pos: { line: 2, column: 8 } });
    expect(err("{ a: 1 }")).toMatchObject({ reason: "syntax", token: "a" });
  });
});

describe("parseServersJson", () => {
  const opts = { secretRef: () => undefined, reserved: () => false };
  const reason = (text: string) => {
    try {
      parseServersJson(text, opts);
    } catch (e) {
      return { code: (e as DaemonError).code, ...(e as DaemonError).params };
    }
    throw new Error("no error");
  };

  test("a README config: command servers and an address alone (http)", () => {
    const out = parseServersJson(README, opts);
    expect([...out.keys()]).toEqual(["github", "docs"]);
    expect(out.get("github")).toEqual({ type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "fake-token-1" } });
    expect(out.get("docs")).toEqual({ type: "http", url: "https://example.test/mcp" });
    expect(parseServersJson('{"mcpServers":{"s":{"type":"sse","url":"https://e.test/sse","headers":{"X-Key":"v"}}}}', opts).get("s")).toEqual({ type: "sse", url: "https://e.test/sse", headers: { "X-Key": "v" } });
    expect(parseServersJson('{"mcpServers":{"s":{"type":"streamableHttp","url":"https://e.test"}}}', opts).get("s")!.type).toBe("http");
  });

  test("errors with the line of what is wrong", () => {
    expect(reason('{\n  "mcpServers": {\n    "a": { "command": "x" }\n    "b": {}\n  }\n}')).toMatchObject({ code: "mcp_json_invalid", reason: "syntax", line: 4 });
    expect(reason('{\n  "servers": {}\n}')).toMatchObject({ reason: "root", line: 1 });
    expect(reason('{\n  "mcpServers": {},\n  "other": 1\n}')).toMatchObject({ reason: "unknown_field", field: "other", line: 3 });
    expect(reason('{"mcpServers": []}')).toMatchObject({ reason: "servers" });
    expect(reason('{"mcpServers": {\n"a b": {"command": "x"}}}')).toMatchObject({ reason: "name", name: "a b", line: 2 });
    expect(reason('{"mcpServers": {\n"a": 1}}')).toMatchObject({ reason: "entry", name: "a", line: 2 });
    expect(reason('{"mcpServers": {"a": {\n"command": "x",\n"disabled": true}}}')).toMatchObject({ reason: "unknown_field", name: "a", field: "disabled", line: 3 });
    expect(reason('{"mcpServers": {"a": {\n"command": "x",\n"headers": {}}}}')).toMatchObject({ reason: "transport_field", field: "headers", line: 3 });
    expect(reason('{"mcpServers": {"a": {\n"args": ["x"]}}}')).toMatchObject({ reason: "field", field: "command", line: 1 });
    expect(reason('{"mcpServers": {"a": {"command": "x",\n"env": {\n"BAD NAME": "v"}}}}')).toMatchObject({ reason: "field", field: "env.BAD NAME", line: 3 });
    expect(reason('{"mcpServers": {"a": {\n"url": "ftp://x"}}}')).toMatchObject({ reason: "field", field: "url", line: 2 });
    expect(reason('{"mcpServers": {"a": {"command": "x",\n"projects": []}}}')).toMatchObject({ reason: "field", field: "projects", line: 2 });
    expect(reason('{"mcpServers": {"a": {"command": "x",\n"projects": ["relative"]}}}')).toMatchObject({ reason: "field", field: "projects", line: 2 });
    expect(reason('{"mcpServers": {"a": {"command": "x", "env": {\n"T": "<secret:zz/T>"}}}}')).toMatchObject({ reason: "secret", field: "env.T", line: 2 });
  });

  test("codex round 1: a type checked first, __proto__, header names without case, deep nesting", () => {
    expect(reason('{"mcpServers": {"a": {\n"type": "stdoi", "command": "x"}}}')).toMatchObject({ reason: "field", field: "type", line: 2 });
    expect(reason('{"mcpServers": {"a": {\n"type": null, "command": "x"}}}')).toMatchObject({ reason: "field", field: "type", line: 2 });
    expect(reason('{"mcpServers": {"a": {"command": "x",\n"__proto__": {"url": "https://e.test"}}}}')).toMatchObject({ reason: "unknown_field", field: "__proto__", line: 2 });
    expect(reason('{"mcpServers": {"a": {"url": "https://e.test", "headers": {"X-A": "1",\n"x-a": "2"}}}}')).toMatchObject({ reason: "duplicate", key: "x-a", line: 2 });
    expect(reason(`{"mcpServers": {"a": {"command": "x", "args": ${"[".repeat(100)}${"]".repeat(100)}}}}`)).toMatchObject({ reason: "syntax", token: "[" });
  });

  test("a connector's name is refused", () => {
    expect(() => parseServersJson('{"mcpServers": {"github": {"command": "x"}}}', { ...opts, reserved: (n) => n === "github" })).toThrow(expect.objectContaining({ params: expect.objectContaining({ reason: "connector", name: "github" }) }));
  });

  test("render and read back: placeholders resolve to the stored references", () => {
    const text = renderServersJson([
      ["fs", { type: "stdio", command: "npx", env: { A: "b" }, secretEnv: { TOKEN: "ref-1" }, projects: ["/repo"] }],
      ["web", { type: "http", url: "https://e.test/", secretHeaders: { Authorization: "ref-2" }, timeoutMs: 5000 }],
    ]);
    expect(text).toContain(`"TOKEN": "${secretPlaceholder("fs", "TOKEN")}"`);
    expect(text).not.toContain("ref-1");
    const refs: Record<string, string> = { "fs/TOKEN": "ref-1", "web/Authorization": "ref-2" };
    const back = parseServersJson(text, { secretRef: (s, n) => refs[`${s}/${n}`], reserved: () => false });
    expect(back.get("fs")).toEqual({ type: "stdio", command: "npx", env: { A: "b" }, secretEnv: { TOKEN: "ref-1" }, projects: ["/repo"] });
    expect(back.get("web")).toEqual({ type: "http", url: "https://e.test/", secretHeaders: { Authorization: "ref-2" }, timeoutMs: 5000 });
  });

  test("direct (MCP-183) survives a round trip of the editor; a non-boolean is refused", () => {
    const text = renderServersJson([["game", { type: "stdio", command: "node", direct: true }]]);
    expect(text).toContain('"direct": true');
    const opts = { secretRef: () => undefined, reserved: () => false };
    expect(parseServersJson(text, opts).get("game")).toEqual({ type: "stdio", command: "node", direct: true });
    expect(() => parseServersJson('{ "mcpServers": { "game": { "command": "node", "direct": "yes" } } }', opts)).toThrow();
  });
});

describe("McpRegistry.saveJson", () => {
  test("a pasted README config adds its servers in one write", async () => {
    const { registry, file, changes } = await setup();
    const { version } = registry.json();
    expect(await registry.saveJson(README, version)).toEqual({ added: ["github", "docs"], changed: [], removed: [] });
    expect((await file()).mcpServers).toEqual({
      github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "fake-token-1" } },
      docs: { type: "http", url: "https://example.test/mcp" },
    });
    expect(changes).toEqual([
      { kind: "server", name: "github" },
      { kind: "server", name: "docs" },
    ]);
    // The same text again changes nothing.
    changes.length = 0;
    expect(await registry.saveJson(registry.json().text, registry.json().version)).toEqual({ added: [], changed: [], removed: [] });
    expect(changes).toEqual([]);
  });

  test("an error changes nothing and names the line", async () => {
    const { registry, file } = await setup({ mcpServers: { a: { command: "x" } } });
    const { version } = registry.json();
    expect(await failure(registry.saveJson('{\n  "mcpServers": {\n    "a": { "command": "x" },\n    "b": { "command": "" }\n  }\n}', version))).toMatchObject({ code: "mcp_json_invalid", reason: "field", name: "b", field: "command", line: 4 });
    expect((await file()).mcpServers).toEqual({ a: { command: "x" } });
    expect(registry.names()).toEqual(["a"]);
  });

  test("a stored secret shows as a placeholder and is kept; a changed value is stored as typed", async () => {
    const { registry, keys, file, changes } = await setup();
    await registry.add("fs", { command: "npx", env: { A: "b" }, secretEnv: { TOKEN: "fake-secret-1" } });
    const ref = registry.get("fs")!.secretEnv!.TOKEN!;
    const { text, version } = registry.json();
    expect(text).not.toContain("fake-secret-1");
    expect(text).toContain('"TOKEN": "<secret:fs/TOKEN>"');
    changes.length = 0;
    // Another field changes: the secret stays under its reference.
    expect(await registry.saveJson(text.replace('"A": "b"', '"A": "c"'), version)).toEqual({ added: [], changed: ["fs"], removed: [] });
    expect(registry.get("fs")).toEqual({ type: "stdio", command: "npx", env: { A: "c" }, secretEnv: { TOKEN: ref } });
    expect(await keys.get(ref)).toBe("fake-secret-1");
    expect(JSON.stringify(await file())).not.toContain("fake-secret-1");
    expect(changes).toEqual([{ kind: "server", name: "fs" }]);
    // A new value in place of the placeholder: plain, as typed; the stored one goes.
    const next = registry.json();
    await registry.saveJson(next.text.replace("<secret:fs/TOKEN>", "fake-plain-2"), next.version);
    expect(registry.get("fs")).toEqual({ type: "stdio", command: "npx", env: { A: "c", TOKEN: "fake-plain-2" } });
    expect(await keys.get(ref)).toBeNull();
  });

  test("rename keeps the secret; delete drops the server and its secret", async () => {
    const { registry, keys, file, changes } = await setup();
    await registry.add("web", { type: "http", url: "https://e.test/", secretHeaders: { Authorization: "fake-bearer" } });
    await registry.add("fs", { command: "x", secretEnv: { K: "fake-k" } });
    const webRef = registry.get("web")!.secretHeaders!.Authorization!;
    const fsRef = registry.get("fs")!.secretEnv!.K!;
    changes.length = 0;
    const { text, version } = registry.json();
    const renamed = JSON.parse(text);
    renamed.mcpServers.remote = renamed.mcpServers.web;
    delete renamed.mcpServers.web;
    delete renamed.mcpServers.fs;
    expect(await registry.saveJson(JSON.stringify(renamed), version, true)).toEqual({ added: ["remote"], changed: [], removed: ["web", "fs"] });
    expect(registry.names()).toEqual(["web", "fs"]);
    expect(await registry.saveJson(JSON.stringify(renamed), version)).toEqual({ added: ["remote"], changed: [], removed: ["web", "fs"] });
    expect(registry.names()).toEqual(["remote"]);
    expect(registry.get("remote")!.secretHeaders).toEqual({ Authorization: webRef });
    expect(await keys.get(webRef)).toBe("fake-bearer");
    expect(await keys.get(fsRef)).toBeNull();
    expect(Object.keys((await file()).mcpServers)).toEqual(["remote"]);
    expect(changes.map((c) => c.kind === "server" && c.name)).toEqual(["web", "fs", "remote"]);
  });

  test("a placeholder used twice: each entry gets its own copy of the value", async () => {
    const { registry, keys } = await setup();
    await registry.add("a", { command: "x", secretEnv: { T: "fake-shared" } });
    const { version } = registry.json();
    await registry.saveJson('{"mcpServers": {"a": {"command": "x", "env": {"T": "<secret:a/T>"}}, "b": {"command": "y", "env": {"U": "<secret:a/T>"}}}}', version);
    const ra = registry.get("a")!.secretEnv!.T!;
    const rb = registry.get("b")!.secretEnv!.U!;
    expect(ra).not.toBe(rb);
    expect(await keys.get(rb)).toBe("fake-shared");
    const now = registry.json();
    await registry.saveJson('{"mcpServers": {"b": {"command": "y", "env": {"U": "<secret:b/U>"}}}}', now.version);
    expect(await keys.get(ra)).toBeNull();
    expect(await keys.get(rb)).toBe("fake-shared");
  });

  test("project access: paths as main folders; a change of the list alone restarts nothing", async () => {
    const { registry, changes, file } = await setup({}, async (p) => p.replace(/\/worktree$/, ""));
    await registry.add("fs", { command: "x" });
    changes.length = 0;
    let doc = registry.json();
    await registry.saveJson(doc.text.replace('"command": "x"', '"command": "x", "projects": ["/repo/worktree", "/other"]'), doc.version);
    expect(registry.get("fs")!.projects).toEqual(["/repo", "/other"]);
    expect((await file()).mcpServers.fs.projects).toEqual(["/repo", "/other"]);
    expect(changes).toEqual([{ kind: "server", name: "fs", access: true }]);
    doc = registry.json();
    expect(doc.text).toContain('"projects": [\n        "/repo",\n        "/other"\n      ]');
    // Removing the field makes it global again.
    await registry.saveJson('{"mcpServers": {"fs": {"command": "x"}}}', doc.version);
    expect(registry.get("fs")!.projects).toBeUndefined();
  });

  test("connectors' entries are left out, kept, and their names refused", async () => {
    const connector = { type: "http", url: "https://api.example.test/mcp", connector: "github", secretHeaders: { Authorization: "ref-c" } };
    const { registry, file } = await setup({ mcpServers: { github: connector, a: { command: "x" } } });
    const doc = registry.json();
    expect(doc.connectors).toEqual(["github"]);
    expect(doc.text).not.toContain("github");
    expect(await failure(registry.saveJson('{"mcpServers": {"github": {"command": "x"}}}', doc.version))).toMatchObject({ reason: "connector", name: "github" });
    expect(await failure(registry.saveJson('{"mcpServers": {"x": {"command": "x", "env": {"T": "<secret:github/Authorization>"}}}}', doc.version))).toMatchObject({ reason: "secret" });
    await registry.saveJson('{"mcpServers": {}}', doc.version);
    expect((await file()).mcpServers).toEqual({ github: connector });
    expect(registry.names()).toEqual(["github"]);
  });

  test("codex round 1: the old owner keeps its reference when a new server copies it first", async () => {
    const { registry, keys, file } = await setup();
    await registry.add("a", { command: "x", secretEnv: { T: "fake-owned" } });
    const ref = registry.get("a")!.secretEnv!.T!;
    const { version } = registry.json();
    expect(await registry.saveJson('{"mcpServers": {"b": {"command": "y", "env": {"U": "<secret:a/T>"}}, "a": {"command": "x", "env": {"T": "<secret:a/T>"}}}}', version)).toEqual({ added: ["b"], changed: [], removed: [] });
    expect(registry.get("a")!.secretEnv!.T).toBe(ref);
    const copy = registry.get("b")!.secretEnv!.U!;
    expect(copy).not.toBe(ref);
    expect((await file()).mcpServers.b.secretEnv.U).toBe(copy);
    expect(await keys.get(copy)).toBe("fake-owned");
  });

  test("codex round 1: an unchanged entry stays the same (field and key order aside); a lost secret's placeholder is refused", async () => {
    const { registry, keys, changes } = await setup();
    await registry.add("a", { command: "x", env: { B: "1", A: "2" }, secretEnv: { T: "fake-t" }, timeoutMs: 5000 });
    const entry = (registry as unknown as { servers: Map<string, unknown> }).servers.get("a");
    changes.length = 0;
    const { version } = registry.json();
    expect(await registry.saveJson('{"mcpServers": {"a": {"timeoutMs": 5000, "env": {"T": "<secret:a/T>", "A": "2", "B": "1"}, "command": "x"}}}', version)).toEqual({ added: [], changed: [], removed: [] });
    expect((registry as unknown as { servers: Map<string, unknown> }).servers.get("a")).toBe(entry);
    expect(changes).toEqual([]);
    await keys.delete(registry.get("a")!.secretEnv!.T!);
    expect(await failure(registry.saveJson(registry.json().text, registry.json().version))).toMatchObject({ reason: "secret", field: "env.T" });
  });

  test("codex round 2: projects alone (keys reordered) keep what runs; a store without `has` is read", async () => {
    const { registry, keys, changes } = await setup();
    await registry.add("a", { command: "x", env: { B: "1", A: "2" } });
    const runs = entryKey(registry.get("a")!);
    changes.length = 0;
    let doc = registry.json();
    expect(await registry.saveJson('{"mcpServers": {"a": {"command": "x", "env": {"A": "2", "B": "1"}, "projects": ["/repo"]}}}', doc.version)).toEqual({ added: [], changed: ["a"], removed: [] });
    expect(entryKey(registry.get("a")!)).toBe(runs);
    expect(registry.get("a")!.projects).toEqual(["/repo"]);
    expect(changes).toEqual([{ kind: "server", name: "a", access: true }]);
    // A key store that cannot tell without a read: a lost value's placeholder is still refused.
    await registry.add("b", { command: "y", secretEnv: { T: "fake-b" } });
    const ref = registry.get("b")!.secretEnv!.T!;
    await keys.delete(ref);
    (keys as unknown as { has?: unknown }).has = undefined;
    doc = registry.json();
    expect(await failure(registry.saveJson(doc.text, doc.version))).toMatchObject({ reason: "secret", field: "env.T" });
  });

  test("codex round 2: the size is counted in UTF-8 bytes", async () => {
    const { registry } = await setup();
    const big = "я".repeat(600 * 1024);
    expect(await failure(registry.saveJson(`{"mcpServers": {"a": {"command": "${big}"}}}`, registry.json().version))).toMatchObject({ reason: "size" });
  });

  test("a text made before a change elsewhere is refused", async () => {
    const { registry } = await setup();
    const { text, version } = registry.json();
    await registry.add("a", { command: "x" });
    expect(await failure(registry.saveJson(text, version))).toMatchObject({ code: "mcp_json_stale" });
    expect(registry.names()).toEqual(["a"]);
  });
});

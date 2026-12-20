// MCP tools for the model (MCP-048), the pure parts: names, schemas, results, errors, `${VAR}`, settings,
// and the permission decision of MCP calls.
import { describe, expect, test } from "bun:test";
import { validateToolArguments } from "@mariozechner/pi-ai";
import { DaemonError } from "../errors.ts";
import { decide, type CallContext } from "../permissions/policy.ts";
import { PermissionRules } from "../permissions/store.ts";
import { FAKE_PNG } from "../testing/fake-mcp.ts";
import { entryVariables, expandEntry, parseGlobalEntry, parseProjectEntry, parseToolSettings } from "./config.ts";
import { buildMcpTools, cleanMcpOff, MAX_MCP_OFF, MAX_SCRIPT_JSON_DEPTH, MAX_SCRIPT_RESULT_BYTES, mcpErrorText, mcpToolName, scriptValue, toAgentResult, toolParameters, useCodeMode } from "./tools.ts";

const folder = { project: "/p", root: "/p" };

describe("names", () => {
  test("mcp__<server>__<tool>; odd characters become `_`; long names are cut with a stable hash", () => {
    expect(mcpToolName("fs", "read_file")).toBe("mcp__fs__read_file");
    expect(mcpToolName("fs", "read.file/v2")).toBe("mcp__fs__read_file_v2");
    const long = mcpToolName("server", "t".repeat(80));
    expect(long).toHaveLength(64);
    expect(long).toBe(mcpToolName("server", "t".repeat(80)));
    expect(long).not.toBe(mcpToolName("server", `${"t".repeat(79)}u`));
  });

  test("two tools that map to one name: the second is skipped with a log line", () => {
    const logs: string[] = [];
    const set = buildMcpTools(
      [{ name: "s", scope: "global", tools: [{ name: "a.b", inputSchema: { type: "object" } }, { name: "a_b", inputSchema: { type: "object" } }] }],
      folder,
      async () => ({ content: [] }),
      { mode: "direct", threshold: 20 },
      (l) => logs.push(l),
    );
    expect(set.tools.map((t) => t.name)).toEqual(["mcp__s__a_b"]);
    expect(set.calls.get("mcp__s__a_b")).toEqual({ server: "s", scope: "global", tool: "a.b", readOnly: false });
    expect(logs.join("\n")).toContain("tool a_b of s skipped");
  });
});

describe("schemas", () => {
  test("local $refs are inlined, a recursive one ends as anything, naming keywords go; pi validates with it", () => {
    const notes: string[] = [];
    const p = toolParameters(
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { point: { $ref: "#/$defs/Point", description: "where" }, tree: { $ref: "#/$defs/Node" }, $ref: { type: "string" } },
        required: ["point"],
        $defs: {
          Point: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
          Node: { type: "object", properties: { children: { type: "array", items: { $ref: "#/$defs/Node" } } } },
        },
      },
      (n) => notes.push(n),
    );
    expect(JSON.stringify(p)).not.toContain("$defs");
    expect(JSON.stringify(p)).not.toContain("$schema");
    expect((p.properties as Record<string, unknown>).point).toEqual({
      type: "object",
      properties: { x: { type: "number" }, y: { type: "number" } },
      required: ["x", "y"],
      description: "where",
    });
    // A property named `$ref` is a property, not a reference.
    expect((p.properties as Record<string, unknown>).$ref).toEqual({ type: "string" });
    expect(notes.some((n) => n.includes("recursive $ref #/$defs/Node"))).toBe(true);
    const tool = { name: "t", description: "", parameters: p as never };
    expect(validateToolArguments(tool, { type: "toolCall", id: "1", name: "t", arguments: { point: { x: "1", y: 2 } } })).toEqual({ point: { x: 1, y: 2 } });
    expect(() => validateToolArguments(tool, { type: "toolCall", id: "1", name: "t", arguments: { point: { x: 1 } } })).toThrow(/Validation failed/);
  });

  test("literal values (const, enum, default) are copied as they are; $refs that multiply past the budget give any object", () => {
    const p = toolParameters({ type: "object", properties: { a: { const: { $id: "x", $ref: "#/nope" }, default: { $schema: 1 }, enum: [{ $defs: 1 }] } } });
    expect((p.properties as Record<string, unknown>).a).toEqual({ const: { $id: "x", $ref: "#/nope" }, default: { $schema: 1 }, enum: [{ $defs: 1 }] });
    // Each level refers to the next four times: 4^6 copies of 20 properties.
    const defs: Record<string, unknown> = {};
    for (let i = 0; i < 6; i++) defs[`L${i}`] = { type: "object", properties: Object.fromEntries(["a", "b", "c", "d"].map((k) => [k, { $ref: `#/$defs/L${i + 1}` }])) };
    defs.L6 = { type: "object", properties: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, { type: "string" }])) };
    const notes: string[] = [];
    expect(toolParameters({ type: "object", properties: { root: { $ref: "#/$defs/L0" } }, $defs: defs }, (n) => notes.push(n))).toEqual({ type: "object", properties: {}, additionalProperties: true });
    expect(notes).toEqual(["over 20000 nodes once $refs are inlined"]);
  });

  test("no schema, a non-object top or one pi cannot compile: any object; a missing `properties` is added", () => {
    const notes: string[] = [];
    const any = { type: "object", properties: {}, additionalProperties: true };
    expect(toolParameters(undefined, (n) => notes.push(n))).toEqual(any);
    expect(toolParameters({ type: "string" }, (n) => notes.push(n))).toEqual(any);
    expect(toolParameters({ type: "object", properties: { a: { type: "string", pattern: "(" } } }, (n) => notes.push(n))).toEqual(any);
    expect(notes).toHaveLength(3);
    expect(toolParameters({ type: "object" })).toEqual({ type: "object", properties: {} });
    // Only what every format sends: a top-level `oneOf` would refuse calls the model could not foresee.
    const top: string[] = [];
    expect(toolParameters({ type: "object", properties: { a: { type: "string" } }, required: ["a"], oneOf: [{ required: ["a"] }], additionalProperties: false }, (n) => top.push(n))).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
    });
    expect(top).toEqual(["top-level oneOf, additionalProperties not sent"]);
    expect(toolParameters({ properties: { a: { type: "number" } } })).toEqual({ properties: { a: { type: "number" } }, type: "object" });
  });
});

describe("results", () => {
  test("text, images, resources and links in order; structured content alone becomes JSON", () => {
    const r = toAgentResult(
      {
        content: [
          { type: "text", text: "a picture:" },
          { type: "image", data: FAKE_PNG, mimeType: "image/png" },
          { type: "resource", resource: { uri: "file:///n.txt", mimeType: "text/plain", text: "note body" } },
          { type: "resource", resource: { uri: "file:///b.bin", blob: "AAAA" } },
          { type: "resource_link", uri: "file:///o.txt", name: "other" },
          { type: "audio", data: "AAAA", mimeType: "audio/wav" },
        ],
      },
      "s",
      "media",
    );
    // In the server's order: the caption, its picture, the rest (MCP-054).
    expect(r.content[0]).toEqual({ type: "text", text: "a picture:" });
    expect(r.content[1]).toEqual({ type: "image", data: FAKE_PNG, mimeType: "image/png" });
    expect(r.content[2]).toEqual({
      type: "text",
      text: '\n[resource file:///n.txt (text/plain)]\nnote body\n[resource file:///b.bin] binary, 3 B: not shown\n[resource link file:///o.txt "other"]\n[audio audio/wav: not shown]',
    });
    expect(r.details).toMatchObject({ server: "s", tool: "media", truncated: false });
    const st = toAgentResult({ content: [], structuredContent: { n: 42 } }, "s", "structured");
    expect(st.content).toEqual([{ type: "text", text: '{\n  "n": 42\n}' }]);
    expect(st.details.structured).toEqual({ n: 42 });
    expect(toAgentResult({ content: [] }, "s", "t").content).toEqual([{ type: "text", text: "(no output)" }]);
  });

  test("structured content next to text reaches the model unless a text block is that JSON; a big one is not kept in details", () => {
    const mixed = toAgentResult({ content: [{ type: "text", text: "summary" }], structuredContent: { n: 1 } }, "s", "t");
    expect(mixed.content).toEqual([{ type: "text", text: 'summary\n{\n  "n": 1\n}' }]);
    const same = toAgentResult({ content: [{ type: "text", text: '{"n":1}' }], structuredContent: { n: 1 } }, "s", "t");
    expect(same.content).toEqual([{ type: "text", text: '{"n":1}' }]);
    const big = toAgentResult({ content: [], structuredContent: { s: "x".repeat(200) } }, "s", "t", 100);
    expect(big.details.structured).toBeUndefined();
    expect(big.details.truncated).toBe(true);
  });

  test("long text keeps its head with a note; images over the cap are named, not sent", () => {
    const r = toAgentResult({ content: [{ type: "text", text: "é".repeat(100) }] }, "s", "big", 51);
    const text = (r.content[0] as { text: string }).text;
    expect(text).toBe(`${"é".repeat(25)}\n[output truncated: showing first 51 B of 200 B]`);
    expect(r.details).toMatchObject({ bytes: 200, truncated: true });
    const five = Array.from({ length: 5 }, () => ({ type: "image" as const, data: FAKE_PNG, mimeType: "image/png" }));
    const imgs = toAgentResult({ content: five }, "s", "pics");
    expect(imgs.content.filter((c) => c.type === "image")).toHaveLength(4);
    expect((imgs.content.at(-1) as { text: string }).text).toMatch(/^\[image image\/png, .*: not shown\]$/);
  });

  test("captions stay next to their pictures; a cut keeps the pictures in place (MCP-054)", () => {
    const pic = { type: "image" as const, data: FAKE_PNG, mimeType: "image/png" };
    const r = toAgentResult({ content: [{ type: "text", text: "first" }, pic, { type: "text", text: "second" }, pic] }, "s", "t");
    expect(r.content.map((c) => (c.type === "text" ? c.text : "IMG"))).toEqual(["first", "IMG", "\nsecond", "IMG"]);
    const cut = toAgentResult({ content: [{ type: "text", text: "a".repeat(40) }, pic, { type: "text", text: "b".repeat(40) }, pic] }, "s", "t", 50);
    expect(cut.content.map((c) => (c.type === "text" ? c.text : "IMG"))).toEqual(["a".repeat(40), "IMG", `\n${"b".repeat(8)}`, "IMG", "\n[output truncated: showing first 50 B of 81 B]"]);
  });

  test("a tool error throws its text (pi gives the model an error result)", () => {
    expect(() => toAgentResult({ content: [{ type: "text", text: "it failed" }], isError: true }, "s", "fail")).toThrow('MCP tool "fail" of server "s" returned an error:\nit failed');
  });

  test("daemon errors read as plain text with what to do", () => {
    expect(mcpErrorText(new DaemonError("mcp_timeout", { name: "s", tool: "t", timeoutMs: 60000 }), "s", "t")).toBe(
      'MCP tool "t" of server "s" did not answer within 60 s; the call was cancelled. Try again with less work, or continue without it.',
    );
    expect(mcpErrorText(new DaemonError("mcp_unauthorized", { name: "s" }), "s", "t")).toContain("needs the user to log in");
    expect(mcpErrorText(new DaemonError("mcp_request_failed", { name: "s" }, "MCP error -32602: bad"), "s", "t")).toContain("answered with an error: MCP error -32602: bad");
    expect(mcpErrorText(new DaemonError("aborted"), "s", "t")).toBe("Aborted: the session was stopped");
    expect(mcpErrorText(new DaemonError("mcp_server_changed", { name: "s", tool: "t" }), "s", "t")).toContain("was not called: the server changed");
    expect(mcpErrorText(new Error("boom"), "s", "t")).toBe('MCP tool "t" of server "s" failed: boom');
  });
});

describe("settings and the threshold", () => {
  test("defaults and a wrong field", () => {
    expect(parseToolSettings(undefined)).toEqual({ settings: { mode: "auto", threshold: 20 } });
    expect(parseToolSettings({ mode: "code", threshold: 3 })).toEqual({ settings: { mode: "code", threshold: 3 } });
    expect(parseToolSettings({ threshold: 0 })).toMatchObject({ settings: { threshold: 20 }, field: "threshold" });
    expect(parseToolSettings({ mode: "nope" })).toMatchObject({ field: "mode" });
  });

  test("Code Mode over the threshold (auto) and in mode code; direct up to it and in mode direct; none without tools", () => {
    const tools = Array.from({ length: 3 }, (_, i) => ({ name: `t${i}`, inputSchema: { type: "object" }, annotations: { readOnlyHint: i === 0 } }));
    const build = (mode: "auto" | "direct" | "code", threshold: number, list = tools) =>
      buildMcpTools([{ name: "s", scope: "global", tools: list }], folder, async () => ({ content: [] }), { mode, threshold }, () => {});
    const names = (set: ReturnType<typeof build>) => set.tools.map((t) => t.name);
    const over = build("auto", 2);
    expect(names(over)).toEqual(["mcp_search", "mcp_describe"]);
    expect(over.code!.map((t) => [t.name, t.tool, t.readOnly])).toEqual([
      ["mcp__s__t0", "t0", true],
      ["mcp__s__t1", "t1", false],
      ["mcp__s__t2", "t2", false],
    ]);
    // The calls stay known by their pi names: a script's calls are checked by them.
    expect([...over.calls.keys()]).toEqual(["mcp__s__t0", "mcp__s__t1", "mcp__s__t2"]);
    expect(names(build("auto", 3))).toEqual(["mcp__s__t0", "mcp__s__t1", "mcp__s__t2"]);
    expect(build("auto", 3).code).toBeUndefined();
    expect(names(build("direct", 1))).toEqual(["mcp__s__t0", "mcp__s__t1", "mcp__s__t2"]);
    expect(names(build("code", 20))).toEqual(["mcp_search", "mcp_describe"]);
    expect(build("code", 20, [])).toEqual({ tools: [], calls: new Map() });
    expect([useCodeMode({ mode: "code", threshold: 20 }, 0), useCodeMode({ mode: "auto", threshold: 20 }, 21), useCodeMode({ mode: "auto", threshold: 20 }, 20)]).toEqual([false, true, false]);
  });

  test("a server marked direct (MCP-183): its tools stay the model's own in Code Mode and do not count toward the threshold", () => {
    const list = (n: number, p: string) => Array.from({ length: n }, (_, i) => ({ name: `${p}${i}`, inputSchema: { type: "object" } }));
    const build = (mode: "auto" | "direct" | "code", threshold: number, other = list(3, "o")) =>
      buildMcpTools(
        [
          { name: "game", scope: "global", direct: true, tools: list(2, "g") },
          { name: "big", scope: "global", tools: other },
        ],
        folder,
        async () => ({ content: [] }),
        { mode, threshold },
        () => {},
      );
    const names = (set: ReturnType<typeof build>) => set.tools.map((t) => t.name);
    // Over the threshold: the others go through Code Mode, the game's tools stay direct and out of the search.
    const over = build("auto", 2);
    expect(names(over)).toEqual(["mcp_search", "mcp_describe", "mcp__game__g0", "mcp__game__g1"]);
    expect(over.code!.map((t) => t.name)).toEqual(["mcp__big__o0", "mcp__big__o1", "mcp__big__o2"]);
    expect([...over.direct!.keys()]).toEqual(["mcp__big__o0", "mcp__big__o1", "mcp__big__o2"]);
    expect(over.calls.get("mcp__game__g0")).toMatchObject({ server: "game", tool: "g0" });
    // Five tools, threshold 3: only the three others count, so no Code Mode at all.
    expect(names(build("auto", 3))).toEqual(["mcp__big__o0", "mcp__big__o1", "mcp__big__o2", "mcp__game__g0", "mcp__game__g1"]);
    expect(build("auto", 3).code).toBeUndefined();
    // Mode code with only direct servers: nothing to search, the tools as they are.
    expect(names(build("code", 20, []))).toEqual(["mcp__game__g0", "mcp__game__g1"]);
    expect(names(build("code", 20))).toEqual(["mcp_search", "mcp_describe", "mcp__game__g0", "mcp__game__g1"]);
  });

  test("direct in a global entry (MCP-183): a boolean, kept only when true; not in a project entry", () => {
    expect(parseGlobalEntry({ command: "node", direct: true }).direct).toBe(true);
    expect(parseGlobalEntry({ command: "node", direct: false }).direct).toBeUndefined();
    expect(() => parseGlobalEntry({ command: "node", direct: "yes" })).toThrow();
    expect(parseProjectEntry({ command: "node", direct: true }).direct).toBeUndefined();
  });

  test("a Code Mode tool calls its server with the turn's expectation; the script gets structured content or text", async () => {
    const seen: unknown[] = [];
    const set = buildMcpTools(
      [{ name: "s", scope: "project", revision: "r1", tools: [{ name: "get", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] }],
      folder,
      async (_f, server, tool, args, opts) => {
        seen.push([server, tool, args, opts.expect]);
        return (args as { structured?: boolean }).structured ? { content: [{ type: "text", text: "{}" }], structuredContent: { n: 1 } } : { content: [{ type: "text", text: "plain" }] };
      },
      { mode: "code", threshold: 20 },
      () => {},
    );
    const get = set.code![0]!;
    const signal = new AbortController().signal;
    expect(await get.invoke({ structured: true }, signal)).toEqual({ n: 1 });
    expect(await get.invoke({}, signal)).toBe("plain");
    expect(seen[0]).toEqual(["s", "get", { structured: true }, { scope: "project", revision: "r1", readOnly: true }]);
    expect(scriptValue({ content: [{ type: "text", text: "x".repeat(40_000) }] }, "s", "t")).toHaveLength(40_000);
    expect(scriptValue({ content: [{ type: "image", data: FAKE_PNG, mimeType: "image/png" }] }, "s", "t")).toBe(
      "[image image/png: not available in a script; it reaches the model only in a direct call]",
    );
    expect(() => scriptValue({ content: [{ type: "text", text: "bad" }], isError: true }, "s", "t")).toThrow('MCP tool "t" of server "s" returned an error:\nbad');
  });

  describe("JSON text reaches a script parsed (MCP-056)", () => {
    const text = (...parts: string[]) => ({ content: parts.map((p) => ({ type: "text" as const, text: p })) });

    test("an object, an array (whitespace around them too)", () => {
      expect(scriptValue(text('{"id":"SHOP-13","labels":["a","b"]}'), "s", "t")).toEqual({ id: "SHOP-13", labels: ["a", "b"] });
      expect(scriptValue(text('\n  [1, {"x": null}]  \n'), "s", "t")).toEqual([1, { x: null }]);
      expect(scriptValue(text("{}"), "s", "t")).toEqual({});
    });

    test("invalid JSON, or JSON that is not an object or array, stays text", () => {
      expect(scriptValue(text('{"id": 1,}'), "s", "t")).toBe('{"id": 1,}');
      expect(scriptValue(text("[1, 2"), "s", "t")).toBe("[1, 2");
      expect(scriptValue(text('{"a":1} trailing'), "s", "t")).toBe('{"a":1} trailing');
      expect(scriptValue(text("42"), "s", "t")).toBe("42");
      expect(scriptValue(text('"quoted"'), "s", "t")).toBe('"quoted"');
      expect(scriptValue(text("null"), "s", "t")).toBe("null");
      expect(scriptValue(text("Found 3 issues"), "s", "t")).toBe("Found 3 issues");
    });

    test("text of several parts: parsed only when all of it together is one JSON value", () => {
      expect(scriptValue(text('{"a":1}', '{"b":2}'), "s", "t")).toBe('{"a":1}\n{"b":2}');
      expect(scriptValue(text("Result:", '{"a":1}'), "s", "t")).toBe('Result:\n{"a":1}');
      expect(scriptValue(text("[1,", "2]"), "s", "t")).toEqual([1, 2]);
    });

    test("not text only, or cut, stays text", () => {
      const withImage = { content: [{ type: "text" as const, text: '{"a":1}' }, { type: "image" as const, data: FAKE_PNG, mimeType: "image/png" }] };
      expect(typeof scriptValue(withImage, "s", "t")).toBe("string");
      const resource = { content: [{ type: "resource" as const, resource: { uri: "file:///a.json", text: '{"a":1}' } }] };
      expect(typeof scriptValue(resource, "s", "t")).toBe("string");
      const big = `[${'"x",'.repeat(300_000)}"x"]`;
      const cut = scriptValue(text(big), "s", "t");
      expect(typeof cut).toBe("string");
      expect(cut as string).toContain("[output truncated");
    });

    test("JSON nested deeper than the sandbox takes stays text", () => {
      const deep = `${"[".repeat(MAX_SCRIPT_JSON_DEPTH + 1)}${"]".repeat(MAX_SCRIPT_JSON_DEPTH + 1)}`;
      expect(scriptValue(text(deep), "s", "t")).toBe(deep);
      const ok = `${"[".repeat(MAX_SCRIPT_JSON_DEPTH)}${"]".repeat(MAX_SCRIPT_JSON_DEPTH)}`;
      expect(Array.isArray(scriptValue(text(ok), "s", "t"))).toBe(true);
    });

    test("JSON with an integer past 2^53 stays text (the id would change)", () => {
      const ids = '{"id":9007199254740993,"name":"a"}';
      expect(scriptValue(text(ids), "s", "t")).toBe(ids);
      expect(scriptValue(text('{"id":9007199254740991,"f":1.5}'), "s", "t")).toEqual({ id: 9007199254740991, f: 1.5 });
    });

    test("a structured result larger than a script takes is a clear error (MCP-054)", () => {
      const huge = { rows: "x".repeat(MAX_SCRIPT_RESULT_BYTES) };
      expect(() => scriptValue({ content: [], structuredContent: huge }, "s", "t")).toThrow("larger than a script takes");
    });

    test("structuredContent wins over the text, JSON or not", () => {
      expect(scriptValue({ ...text('{"a":1}'), structuredContent: { b: 2 } }, "s", "t")).toEqual({ b: 2 });
      expect(scriptValue({ ...text("plain"), structuredContent: { b: 2 } }, "s", "t")).toEqual({ b: 2 });
    });

    test("the direct tool keeps the text as it is", async () => {
      const set = buildMcpTools(
        [{ name: "s", scope: "global", tools: [{ name: "get", inputSchema: { type: "object" } }] }],
        folder,
        async () => text('{"a":1}'),
        { mode: "direct", threshold: 20 },
        () => {},
      );
      const r = await set.tools[0]!.execute("c1", {}, new AbortController().signal);
      expect(r.content).toEqual([{ type: "text", text: '{"a":1}' }]);
    });
  });
});

describe("${VAR} in .mcp.json entries", () => {
  const env = { HOME_DIR: "/home/u", TOKEN: "tok-123456", EMPTY: "" };

  test("command, args, env, url and headers; defaults; an empty variable takes the default", () => {
    const stdio = parseProjectEntry({ command: "${HOME_DIR}/bin/s", args: ["--root", "${MISSING:-/tmp}", "${EMPTY:-dflt}"], env: { T: "${TOKEN}", E: "${EMPTY}" } });
    const r = expandEntry("s", stdio, env);
    expect(r.config).toEqual({ type: "stdio", command: "/home/u/bin/s", args: ["--root", "/tmp", "dflt"], env: { T: "tok-123456", E: "" } });
    expect(r.values).toEqual(["/home/u", "tok-123456"]);
    const http = parseProjectEntry({ type: "http", url: "${BASE:-https://api.example.com}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } });
    expect(expandEntry("w", http, env).config).toEqual({ type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer tok-123456" } });
  });

  test("an unset variable without a default: mcp_env_missing; a URL that is not one after: mcp_server_invalid", () => {
    const stdio = parseProjectEntry({ command: "s", args: ["${NOPE}"] });
    expect(() => expandEntry("s", stdio, env)).toThrow(expect.objectContaining({ code: "mcp_env_missing", params: { name: "s", variable: "NOPE" } }));
    const http = parseProjectEntry({ type: "http", url: "${HOME_DIR}" });
    expect(() => expandEntry("w", http, env)).toThrow(expect.objectContaining({ code: "mcp_server_invalid", params: { field: "url" } }));
    // A global entry gets no variables: its URL is checked when the config is read.
    expect(() => parseGlobalEntry({ type: "http", url: "${MCP_URL}" })).toThrow(expect.objectContaining({ code: "mcp_server_invalid", params: { field: "url" } }));
    expect(entryVariables(parseProjectEntry({ command: "${B}", args: ["${A:-x}"], env: { T: "${B}" } }))).toEqual(["A", "B"]);
    // Parsing a templated URL leaves no scan position behind: every variable is found.
    const web = parseProjectEntry({ type: "http", url: "https://h/${LONG_URL_VARIABLE}", headers: { A: "${T}" } });
    expect(entryVariables(web)).toEqual(["LONG_URL_VARIABLE", "T"]);
    // Without `${`, the URL is still checked when the file is read.
    expect(() => parseProjectEntry({ type: "http", url: "not a url" })).toThrow(expect.objectContaining({ code: "mcp_server_invalid" }));
  });
});

describe("permissions of MCP calls", () => {
  const call = (mode: CallContext["mode"], readOnly: boolean): CallContext => ({
    mode,
    tool: "mcp__fs__read_file",
    args: { path: "/etc/hosts" },
    cwd: "/tmp",
    scope: "/tmp",
    project: "/proj",
    mcp: { server: "fs", scope: "global", tool: "read_file", readOnly },
  });

  test("ask asks every call; auto lets read-only tools through; bypass runs all; «Всегда» is a rule on the tool", async () => {
    const rules = new PermissionRules();
    expect(await decide(call("ask", true), rules)).toEqual({
      allow: false,
      dangerous: false,
      reasons: [{ code: "mcp_tool", params: { server: "fs", tool: "read_file" } }],
      alwaysRules: [{ kind: "mcpTool", scope: "global", server: "fs", tool: "read_file" }],
    });
    expect(await decide(call("auto", true), rules)).toEqual({ allow: true });
    expect(await decide(call("auto", false), rules)).toMatchObject({ allow: false, reasons: [{ code: "mcp_not_read_only", params: { server: "fs", tool: "read_file" } }] });
    expect(await decide(call("bypass", false), rules)).toEqual({ allow: true });
    await rules.addProjectRules("/proj", [{ kind: "mcpTool", scope: "global", server: "fs", tool: "read_file" }]);
    expect(await decide(call("ask", false), rules)).toEqual({ allow: true });
    // A project server of the same name is another tool; so is a plain rule on the model's name.
    expect(await decide({ ...call("ask", false), mcp: { server: "fs", scope: "project", tool: "read_file", readOnly: false } }, rules)).toMatchObject({ allow: false });
    const plain = new PermissionRules();
    await plain.addProjectRules("/proj", [{ kind: "tool", tool: "mcp__fs__read_file" }]);
    expect(await decide(call("ask", false), plain)).toMatchObject({ allow: false });
    expect(await decide({ ...call("ask", false), project: "/other" }, rules)).toMatchObject({ allow: false });
    // Another tool of the server is not covered.
    expect(await decide({ ...call("ask", false), tool: "mcp__fs__write_file", mcp: { server: "fs", scope: "global", tool: "write_file", readOnly: false } }, rules)).toMatchObject({ allow: false });
  });
});

describe("cleanMcpOff (MCP-184)", () => {
  test("keeps well-formed keys once, in order; not a list is null", () => {
    expect(cleanMcpOff(["project:a", "global:b", "project:a", "", "global:", "x:y", 3, "global:c"])).toEqual(["project:a", "global:b", "global:c"]);
    expect(cleanMcpOff("global:a")).toBeNull();
    expect(cleanMcpOff(Array.from({ length: MAX_MCP_OFF }, (_, i) => `global:s${i}`))).toHaveLength(MAX_MCP_OFF);
    expect(cleanMcpOff(Array.from({ length: MAX_MCP_OFF + 1 }, (_, i) => `global:s${i}`))).toBeNull();
  });
});

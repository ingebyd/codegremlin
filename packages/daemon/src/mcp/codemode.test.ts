// Code Mode for MCP (MCP-050), the pure parts: search, describe, and JSON Schema as TypeScript.
import { describe, expect, test } from "bun:test";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import { callLines, createMcpDescribeTool, promoteDescribed, createMcpSearchTool, declareTool, exampleCall, findTool, scriptName, searchTools, tsType, type McpCodeTool } from "./codemode.ts";

function tool(server: string, name: string, description: string, extra: Partial<McpCodeTool> = {}): McpCodeTool {
  return {
    server,
    tool: name,
    name: `mcp__${server}__${name}`,
    scope: "global",
    description,
    parameters: { type: "object", properties: {} },
    readOnly: false,
    invoke: async () => null,
    ...extra,
  };
}

/** 36 tools on three servers, like a tracker, a wiki and a chat. */
const TOOLS: McpCodeTool[] = [
  ...["create_issue", "update_issue", "close_issue", "list_issues", "get_issue", "add_comment", "list_comments", "assign_issue", "label_issue", "search_issues", "list_projects", "get_project"].map((n) =>
    tool("tracker", n, `${n.replace(/_/g, " ")} in the tracker.`),
  ),
  ...["create_page", "get_page", "update_page", "delete_page", "search_pages", "list_spaces", "get_space", "move_page", "list_children", "get_history", "restore_version", "export_pdf"].map((n) =>
    tool("wiki", n, `${n.replace(/_/g, " ")} in the wiki.`),
  ),
  ...["send_message", "list_channels", "read_channel", "search_messages", "add_reaction", "get_user", "list_users", "create_channel", "pin_message", "schedule_message", "upload_file", "get_thread"].map((n) =>
    tool("chat", n, `${n.replace(/_/g, " ")} in the chat.`),
  ),
];

const text = (r: AgentToolResult<unknown>) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

describe("search", () => {
  test("words of the name rank first, then the description; tools that match nothing are left out", () => {
    expect(searchTools(TOOLS, "close issue").map((t) => t.tool).slice(0, 2)).toEqual(["close_issue", "create_issue"]);
    expect(searchTools(TOOLS, "pdf").map((t) => t.tool)).toEqual(["export_pdf"]);
    expect(searchTools(TOOLS, "nothing like this")).toEqual([]);
    expect(searchTools(TOOLS, "message").map((t) => t.server)).toEqual(["chat", "chat", "chat", "chat"]);
    expect(searchTools(TOOLS, "", "wiki")).toHaveLength(12);
    const ru = [tool("s", "a", "Создаёт задачу."), tool("s", "b", "Удаляет страницу.")];
    expect(searchTools(ru, "страницу").map((t) => t.tool)).toEqual(["b"]);
  });

  test("mcp_search: script names, one line each, the count and how to see more; the limit holds", async () => {
    const search = createMcpSearchTool(TOOLS);
    expect(search.description).toContain("36 tools on 3 servers");
    const out = text(await search.execute("1", { query: "issue", limit: 3 }));
    const lines = out.split("\n");
    expect(lines[0]).toBe('8 of 36 MCP tools match "issue", the best 3:');
    expect(lines.slice(1, 4).every((l) => l.startsWith("mcp.tracker."))).toBe(true);
    expect(out).toContain("5 more: narrow the query, or raise limit (up to 30).");
    expect(out).toContain('mcp_describe({ tools: ["mcp.tracker.');
    expect(text(await search.execute("2", { query: "" })).split("\n").filter((l) => l.startsWith("mcp."))).toHaveLength(10);
    expect(text(await search.execute("3", { query: "zzz" }))).toStartWith('No MCP tool matches "zzz"');
    await expect(search.execute("4", { query: "x", server: "nope" })).rejects.toThrow('No MCP server "nope". Servers: tracker, wiki, chat');
  });
});

describe("describe", () => {
  test("names in every form the model may use", () => {
    const t = tool("my-srv", "get.page", "Gets a page.");
    expect(scriptName("my-srv", "get.page")).toBe('mcp["my-srv"]["get.page"]');
    expect(scriptName("wiki", "get_page")).toBe("mcp.wiki.get_page");
    for (const n of ['mcp["my-srv"]["get.page"]', "mcp.my-srv.get.page", "my-srv.get.page", "mcp__my-srv__get.page", "mcp.my-srv.get.page()"]) {
      expect(findTool([t], n)).toBe(t);
    }
  });

  test("a declaration with descriptions, optional and required arguments, enums, arrays and the result type", () => {
    const t = tool("tracker", "create_issue", "Creates an issue.\nReturns the new issue.", {
      readOnly: false,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short title" },
          priority: { enum: ["low", "high"], default: "low" },
          labels: { type: "array", items: { type: "string" } },
          "due-date": { type: ["string", "null"] },
          meta: { type: "object", additionalProperties: { type: "number" } },
        },
        required: ["title"],
      },
      outputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    });
    expect(declareTool(t)).toBe(
      [
        "/**",
        " * Creates an issue.",
        " * Returns the new issue.",
        ' * (server "tracker")',
        " */",
        "mcp.tracker.create_issue(args: {",
        "  /** Short title */",
        "  title: string;",
        '  /** Default: "low". */',
        '  priority?: "low" | "high";',
        "  labels?: string[];",
        '  "due-date"?: string | null;',
        "  meta?: {",
        "    [key: string]: number;",
        "  };",
        "}): Promise<{",
        "  id: number;",
        "}>;",
      ].join("\n"),
    );
  });

  test("odd schemas read as any; a tool without required arguments takes them optionally", () => {
    expect(tsType({ anyOf: [{ type: "string" }, { type: "number" }] }, 0)).toBe("string | number");
    expect(tsType({ type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } }, 0)).toBe("(string | number)[]");
    expect(tsType({ const: 3 }, 0)).toBe("3");
    expect(tsType({}, 0)).toBe("any");
    expect(tsType({ type: "object" }, 0)).toBe("Record<string, any>");
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 10; i++) deep = { type: "array", items: deep };
    expect(tsType(deep, 0)).toContain("any");
    expect(declareTool(tool("s", "t", "")).split("\n").at(-1)).toBe("mcp.s.t(args?: Record<string, any>): Promise<Record<string, any> | any[] | string>;");
  });

  test("mcp_describe: known tools declared, unknown ones with suggestions; only unknown ones is an error", async () => {
    const describeTool = createMcpDescribeTool(TOOLS);
    const out = text(await describeTool.execute("1", { tools: ["mcp.tracker.close_issue", "tracker.closeissue"] }));
    expect(out).toStartWith("```ts\n/**\n * close issue in the tracker.");
    expect(out).toContain("mcp.tracker.close_issue(args?: Record<string, any>): Promise<Record<string, any> | any[] | string>;\n```");
    expect(out).toContain("Unknown MCP tool: tracker.closeissue (did you mean mcp.tracker.close_issue");
    await expect(describeTool.execute("2", { tools: ["nope.nope"] })).rejects.toThrow("Unknown MCP tool: nope.nope");
    await expect(describeTool.execute("3", { tools: ["nope.a", "nope.b"] })).rejects.toThrow("Unknown MCP tools: nope.a");
    const mixed = text(await describeTool.execute("4", { tools: ["wiki.get_page", "nope.a", "nope.b"] }));
    expect(mixed).toContain("mcp.wiki.get_page(");
    expect(mixed).toContain("Unknown MCP tools: nope.a");
  });

  test("the example of mcp_search is valid JSON for names in brackets", async () => {
    const out = text(await createMcpSearchTool([tool("my-srv", "get.page", "Gets a page.")]).execute("1", { query: "page" }));
    const args = /mcp_describe\((.*)\)$/m.exec(out)![1]!.replace("tools:", '"tools":');
    expect(JSON.parse(args)).toEqual({ tools: ['mcp["my-srv"]["get.page"]'] });
  });
});

describe("ready calls (MCP-110)", () => {
  test("a call with the required arguments only, sample values from the schema", () => {
    const t = tool("linear", "list_issues", "Lists issues.", {
      parameters: {
        type: "object",
        properties: {
          team: { type: "string" },
          limit: { type: "integer", minimum: 1 },
          state: { type: "string", enum: ["open", "closed"] },
          order: { type: "string", default: "updated" },
          labels: { type: "array", items: { type: "string" } },
          filter: { type: "object", properties: { assignee: { type: "string" }, mine: { type: "boolean" } }, required: ["mine"] },
          "due-date": { anyOf: [{ type: "null" }, { type: "string", examples: ["2026-12-01"] }] },
          note: { type: "string" },
        },
        required: ["team", "limit", "state", "order", "labels", "filter", "due-date"],
      },
    });
    expect(exampleCall(t)).toBe(
      'return await mcp.linear.list_issues({ team: "<team>", limit: 1, state: "open", order: "updated", labels: ["<labels>"], filter: { mine: true }, "due-date": "2026-12-01" });',
    );
    expect(exampleCall(tool("s", "t", ""))).toBe("return await mcp.s.t({});");
    expect(exampleCall(tool("my-srv", "get.page", "", { parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } }))).toBe(
      'return await mcp["my-srv"]["get.page"]({ n: 1 });',
    );
  });

  test("mcp_describe ends with the ready calls and the direct names; its details name the described tools", async () => {
    const withArgs = TOOLS.map((t) => (t.tool === "get_issue" ? { ...t, parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } : t));
    const r = await createMcpDescribeTool(withArgs).execute("1", { tools: ["tracker.get_issue", "mcp.tracker.get_issue", "wiki.get_page", "nope.x"] });
    const out = text(r);
    expect(out.endsWith(callLines([withArgs.find((t) => t.tool === "get_issue")!, withArgs.find((t) => t.tool === "get_page")!]))).toBe(true);
    expect(out).toContain(
      'Call one in the script tool\'s code (each line is a script of its own; to call several, await each and return what you need):\nreturn await mcp.tracker.get_issue({ id: "<id>" });\nreturn await mcp.wiki.get_page({});\n',
    );
    expect(out).toContain("Or call them directly as the tools mcp__tracker__get_issue, mcp__wiki__get_page, from your next step until the end of this turn.");
    expect(out.indexOf("Unknown MCP tool")).toBeLessThan(out.indexOf("Call one"));
    expect(r.details).toEqual({ tools: ["tracker.get_issue", "mcp.tracker.get_issue", "wiki.get_page", "nope.x"], described: ["mcp__tracker__get_issue", "mcp__wiki__get_page"] });
  });

  test("a result over the limit keeps its ready calls", async () => {
    // Each declaration near its own limits: a long description and many described properties.
    const properties = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, { type: "string", description: "y".repeat(150) }]));
    const long = TOOLS.slice(0, 10).map((t) => ({ ...t, description: "x".repeat(4_000), parameters: { type: "object", properties } }));
    const out = text(await createMcpDescribeTool(long).execute("1", { tools: long.map((t) => `${t.server}.${t.tool}`) }));
    expect(out).toContain("[output truncated at");
    expect(out.endsWith("(only the ones described last stay direct tools).")).toBe(true);
    // Ten described, eight direct: the last eight.
    expect(out).toContain(`directly as the tools ${long.slice(2).map((t) => t.name).join(", ")}, from your next step`);
    expect(out).not.toContain("mcp__tracker__update_issue,");
  });

  test("schema details from the review: allOf keeps its type, array bounds, long values as placeholders", () => {
    const one = (p: Record<string, unknown>) => exampleCall(tool("s", "x", "", { parameters: { type: "object", properties: { v: p }, required: ["v"] } }));
    expect(one({ allOf: [{ type: "string", enum: ["open"] }] })).toBe('return await mcp.s.x({ v: "open" });');
    expect(one({ allOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { properties: { b: { type: "integer" } }, required: ["b"] }] })).toBe(
      'return await mcp.s.x({ v: { a: "<a>", b: 1 } });',
    );
    expect(one({ type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 })).toBe("return await mcp.s.x({ v: [1, 1] });");
    expect(one({ type: "array", items: { type: "string" }, maxItems: 0 })).toBe("return await mcp.s.x({ v: [] });");
    expect(one({ type: "string", default: "a".repeat(40_000) })).toBe('return await mcp.s.x({ v: "<v>" });');
  });

  test("codex round 2: numbers within bounds, tuples by place, unions with their siblings, nested arrays bounded", () => {
    const one = (p: Record<string, unknown>) => exampleCall(tool("s", "x", "", { parameters: { type: "object", properties: { v: p }, required: ["v"] } }));
    expect(one({ type: "integer", exclusiveMinimum: 1 })).toBe("return await mcp.s.x({ v: 2 });");
    expect(one({ type: "number", maximum: 0 })).toBe("return await mcp.s.x({ v: 0 });");
    expect(one({ type: "integer", minimum: 1.5 })).toBe("return await mcp.s.x({ v: 2 });");
    expect(one({ type: "integer", minimum: 3, multipleOf: 5 })).toBe("return await mcp.s.x({ v: 5 });");
    expect(one({ type: "array", prefixItems: [{ type: "number" }, { type: "number" }], items: false, minItems: 2 })).toBe("return await mcp.s.x({ v: [1, 1] });");
    expect(one({ type: "object", properties: { id: { type: "string" } }, required: ["id"], anyOf: [{ properties: { owner: { type: "string" } }, required: ["owner"] }] })).toBe(
      'return await mcp.s.x({ v: { id: "<id>", owner: "<owner>" } });',
    );
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 6; i++) deep = { type: "array", items: deep, minItems: 1000 };
    const call = one(deep);
    expect(call.length).toBeLessThan(1100);
    expect(call).toBe('return await mcp.s.x({ v: "<v>" });');
  });

  test("a tool named twice in one describe counts at its last mention", async () => {
    const r = await createMcpDescribeTool(TOOLS).execute("1", { tools: ["tracker.get_issue", "wiki.get_page", "tracker.get_issue"] });
    expect((r.details as { described: string[] }).described).toEqual(["mcp__wiki__get_page", "mcp__tracker__get_issue"]);
    expect(text(r).match(/mcp\.tracker\.get_issue\(args/g)).toHaveLength(1);
  });
});

describe("token budget of the direct tools (MCP-110)", () => {
  test("promoteDescribed: added last, the oldest give way past the count or the total", () => {
    const cost = (n: string) => ({ a: 10, b: 20, c: 30, d: 5 })[n] ?? 1;
    expect(promoteDescribed(["a", "b"], ["c"], cost, 8, 60)).toEqual(["a", "b", "c"]);
    expect(promoteDescribed(["a", "b"], ["c"], cost, 8, 50)).toEqual(["b", "c"]);
    expect(promoteDescribed(["a", "b", "c"], ["a"], cost, 8, 60)).toEqual(["b", "c", "a"]);
    expect(promoteDescribed(["a", "b", "c"], ["d"], cost, 2, 1000)).toEqual(["c", "d"]);
    expect(promoteDescribed([], ["a", "b", "a"], cost, 8, 1000)).toEqual(["b", "a"]);
  });

  test("a plan's too large tools: no direct name, script only, not in described", async () => {
    const [a, b] = [TOOLS[0]!, TOOLS[1]!];
    const r = await createMcpDescribeTool(TOOLS, (found) => ({ direct: found.filter((t) => t === b), tooLarge: found.filter((t) => t === a) })).execute("1", {
      tools: [`${a.server}.${a.tool}`, `${b.server}.${b.tool}`],
    });
    const out = text(r);
    expect(out).toContain(`Or call this one directly as the tool ${b.name}, from your next step until the end of this turn.`);
    expect(out).toContain(`Not available as a direct tool, its definition is too large for the context: mcp.tracker.create_issue; call it in the script tool.`);
    expect((r.details as { described: string[] }).described).toEqual([b.name]);
    const only = text(await createMcpDescribeTool(TOOLS, (found) => ({ direct: [], tooLarge: found })).execute("2", { tools: [`${a.server}.${a.tool}`] }));
    expect(only).not.toContain("call it directly");
    expect(only.endsWith("(fill in real values for the placeholders). Not available as a direct tool, its definition is too large for the context: mcp.tracker.create_issue; call it in the script tool.")).toBe(true);
  });
});

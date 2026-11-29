// The MCP-053 runner without a live model: a fake LLM (`streamFn`) drives the session through the shipped MCP
// path against the stdio fake servers, in both modes, and the metrics say what reached the context.
import { afterAll, describe, expect, test } from "bun:test";
import { createFakeLlm, type FakeReply } from "../../src/testing/fake-llm.ts";
import { removeBenchHome, runOne, summaryLine } from "./run.ts";
import { EXPECTED, TASKS } from "./tasks.ts";

afterAll(removeBenchHome);

const t1 = TASKS.find((t) => t.id === "t1-p1-bugs")!;
const answer = `${EXPECTED.p1Bugs.length} issues: ${EXPECTED.p1Bugs.join(", ")}`;
const usage = (input: number): FakeReply["usage"] => ({ input, output: 10 });

async function run(mode: "direct" | "code", tools: number, replies: FakeReply[]) {
  const llm = createFakeLlm();
  llm.reply(...replies);
  const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: t1, mode, tools, timeoutSec: 60, streamFn: llm.streamFn });
  return { m, llm };
}

const toolNames = (llm: ReturnType<typeof createFakeLlm>, n = 0) => (llm.calls[n]?.tools ?? []).map((t) => t.name);

describe("runOne with a fake LLM", () => {
  test("direct: every MCP tool given to the model, the whole search result in the context", async () => {
    const { m, llm } = await run("direct", 25, [
      { toolCalls: [{ name: "mcp__tracker__search_issues", args: { project: "SHOP", state: "open", label: "bug" } }], usage: usage(5000) },
      { toolCalls: [{ name: "mcp__tracker__nonexistent", args: {} }, { name: "bash", args: { command: "curl https://example.invalid" } }], usage: usage(9000) },
      { text: [answer], usage: usage(9500) },
    ]);
    const names = toolNames(llm);
    expect(names.filter((n) => n.startsWith("mcp__")).length).toBe(25);
    expect(names).not.toContain("script");
    expect(llm.calls[0]!.systemPrompt).not.toContain("# MCP tools and scripts");
    expect(llm.calls[0]!.systemPrompt).not.toContain("start_task");
    expect(m).toMatchObject({ solved: true, status: "done", mode: "direct", tools: 25, turns: 3, promptTokens: 23500, firstPromptTokens: 5000, maxPromptTokens: 9500 });
    expect(m.toolCalls).toEqual({ mcp__tracker__search_issues: 1, mcp__tracker__nonexistent: 1, bash: 1 });
    // The shell call is asked about (mode Ask) and denied by the runner.
    expect(m.denied).toBe(1);
    expect(m.callErrors).toBe(2);
    expect(m.serverCalls).toBe(1);
    expect(m.serverBytes).toBeGreaterThan(10_000);
    // The direct result is the server's text (pretty-printed by the daemon: a little more).
    expect(m.mcpResultBytes).toBeGreaterThanOrEqual(m.serverBytes);
    expect(summaryLine(m)).toContain("SOLVED");
  });

  test("code: search, describe and script instead of the MCP tools; only the script's value reaches the context", async () => {
    const code = `const r = await mcp.tracker.search_issues({ project: "SHOP", state: "open", label: "bug", limit: 100 });
return r.issues.filter((i) => i.priority === "p1").map((i) => i.key);`;
    const { m, llm } = await run("code", 50, [
      { toolCalls: [{ name: "mcp_search", args: { query: "tracker issues search" } }], usage: usage(3000) },
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.tracker.search_issues"] } }], usage: usage(3500) },
      { toolCalls: [{ name: "script", args: { code: "await mcp.tracker.no_such_tool({});" } }], usage: usage(4000) },
      { toolCalls: [{ name: "script", args: { code } }], usage: usage(4200) },
      { text: [answer], usage: usage(4500) },
    ]);
    const names = toolNames(llm);
    expect(names.filter((n) => n.startsWith("mcp"))).toEqual(["mcp_search", "mcp_describe"]);
    expect(names).toContain("script");
    expect(llm.calls[0]!.systemPrompt).toContain("# MCP tools and scripts");
    expect(m).toMatchObject({ solved: true, mode: "code", tools: 50, turns: 5, scriptCalls: 2, scriptFailures: 1, callErrors: 1, innerCalls: 1, innerErrors: 0 });
    expect(m.serverCalls).toBe(1);
    expect(m.mcpResultBytes).toBeLessThan(m.serverBytes / 2);
  });

  test("a wrong answer is not solved and says why; the bulk edit is checked on the servers' state", async () => {
    const { m } = await run("direct", 10, [{ text: ["SHOP-1"] }]);
    expect(m.solved).toBe(false);
    expect(m.note).toContain("keys");
    const t3 = TASKS.find((t) => t.id === "t3-relabel")!;
    const llm = createFakeLlm();
    const [key] = EXPECTED.relabel;
    llm.reply({ toolCalls: [{ name: "mcp__tracker__update_issue", args: { key, labels: ["auth"] } }] }, { text: ["changed 1"] });
    const r = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: t3, mode: "direct", tools: 10, timeoutSec: 60, streamFn: llm.streamFn });
    // Every call asks in Ask; the runner approves MCP calls.
    expect(r).toMatchObject({ solved: false, serverCalls: 1, serverErrors: 0, denied: 0 });
  });

  test("a timeout that is not a positive number is refused before anything starts", async () => {
    const t1 = TASKS[0]!;
    for (const timeoutSec of [Number.NaN, 0, -5]) {
      await expect(runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: t1, mode: "direct", tools: 10, timeoutSec })).rejects.toThrow("positive number");
    }
  });
});

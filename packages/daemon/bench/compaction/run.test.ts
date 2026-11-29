// The COMPACT-061 harness without a live model or network: a fake LLM (`streamFn`) drives the session, the
// summary requests get their own fake answers, and a fake `fetch` stands for OpenRouter.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { createFakeLlm, type FakeReply } from "../../src/testing/fake-llm.ts";
import { SUMMARY_SYSTEM_PROMPT } from "../../src/compaction/summary.ts";
import { keyCheckBefore, meteredFetch, readKeyFile, removeBenchHome, runOne, scrub, summaryLine, type JevBudget, type OpenRouterMetrics } from "./run.ts";
import { report } from "./report.ts";
import { DEBUG_CHECKS, RULES, TASKS, checksOutput, constValue, firstFailing, makeFacts, makeSpecs, returnedString } from "./tasks.ts";

afterAll(removeBenchHome);

const task = (id: string) => TASKS.find((t) => t.id === id)!;
const KEY = "sk-or-v1-bench-test-key-0123456789";

/** The session's requests go to `main`, the summary's to `summary` (each its own queue). */
function llms() {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) =>
    (context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary : main).streamFn(model, context, options);
  return { main, summary, streamFn };
}

/** A fake Decisions endpoint: every question answered `noul` (0: drop), or `status` instead. */
function fakeOpenRouter(opts: { noul?: number; status?: number } = {}) {
  const seen: { auth: string | null; body: string }[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push({ auth: new Headers(init?.headers).get("authorization"), body: String(init?.body) });
    if (opts.status) return new Response('{"error":"payment required"}', { status: opts.status });
    const questions = Object.keys(JSON.parse(String(init?.body)).questions as Record<string, unknown>);
    const answers = Object.fromEntries(questions.map((q) => [q, { noul: opts.noul ?? 0 }]));
    return new Response(JSON.stringify({ answers, usage: { input_tokens: 2000, output_tokens: 6 } }), { status: 200 });
  }) as typeof fetch;
  return { seen, fetchFn };
}

const read = (path: string): FakeReply["toolCalls"] => [{ name: "read", args: { path } }];
const usage = (input: number): FakeReply["usage"] => ({ input, output: 50 });
const factsAnswer = () => makeFacts().map((f) => `${f.module}: ${f.code}`).join("\n");

/** The facts task read file by file, the context counted near full after the ninth file (a compaction then). */
function factsReplies(): FakeReply[] {
  const files = makeFacts();
  return [
    ...files.map((f, i) => ({ toolCalls: read(f.file), usage: usage(i < 8 ? 3000 + i * 2000 : i === 8 ? 27000 : 6000 + (i - 9) * 300) })),
    { text: [factsAnswer()], usage: usage(9000) },
  ];
}

describe("tasks", () => {
  test("facts: every code needed, a missing or invented one is lost", async () => {
    const t = task("facts");
    expect(t.check("", [factsAnswer()])).toMatchObject({ ok: true, score: { got: 14, of: 14 }, lost: [] });
    const [first, ...rest] = makeFacts();
    const r = t.check("", [`${rest.map((f) => `- **${f.module}**: \`${f.code}\``).join("\n")}\nZZZ-ZZZ`]);
    expect(r.ok).toBe(false);
    expect(r.score).toEqual({ got: 13, of: 14 });
    expect(r.lost).toEqual([`${first!.module}: ${first!.code} (${first!.file})`, "invented ZZZ-ZZZ"]);
    // Codes without their modules, or two modules' codes swapped, are lost too.
    expect(t.check("", [makeFacts().map((f) => f.code).join("\n")]).score.got).toBe(0);
    const [a, b] = makeFacts();
    const swapped = factsAnswer().replace(`${a!.module}: ${a!.code}`, `${a!.module}: ${b!.code}`).replace(`${b!.module}: ${b!.code}`, `${b!.module}: ${a!.code}`);
    const sw = t.check("", [swapped]);
    expect(sw).toMatchObject({ ok: false, score: { got: 12, of: 14 } });
    expect(sw.lost[0]).toBe(`${a!.module}: ${a!.code} (${a!.file}), answered ${b!.code}`);
    // A code inside a longer token is not that code.
    expect(t.check("", [factsAnswer().replace(a!.code, `${a!.code}X`)]).score.got).toBe(13);
    // Each file has its code once, inside long prose.
    const dir = await mkdtemp(join(tmpdir(), "compbench-test-"));
    try {
      await t.setup(dir);
      const text = await readFile(join(dir, first!.file), "utf8");
      expect(text.length).toBeGreaterThan(10_000);
      expect(text.split(first!.code)).toHaveLength(2);
      expect(text).toContain(`ACCESS CODE for module ${first!.module}: ${first!.code}`);
      // A chain: only the file before names the next one; the last ends it.
      const list = makeFacts();
      expect(new Set(list.map((f) => f.file)).size).toBe(list.length);
      expect(t.turns[0]).toContain("notes/start.md");
      for (const f of list.slice(1)) expect(t.turns[0]).not.toContain(f.file);
      for (const [i, f] of list.entries()) {
        const last = (await readFile(join(dir, f.file), "utf8")).trimEnd().split("\n").at(-1);
        expect(last).toBe(`NEXT NOTE: ${list[i + 1]?.file ?? "none"}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("debug: the runner stops at the first failure; fixes move it on; the answer needs every code", async () => {
    const t = task("debug");
    const dir = await mkdtemp(join(tmpdir(), "compbench-test-"));
    try {
      await t.setup(dir);
      expect(firstFailing(dir)).toBe(0);
      const out = checksOutput(dir, 1);
      expect(out.length).toBeGreaterThan(12_000);
      const c0 = DEBUG_CHECKS[0]!;
      expect(out).toContain(`FAIL check 1/8 (${c0.what}) [${c0.code}] ${c0.file}: ${c0.name} must be ${c0.good}, found ${c0.bad}`);
      // The failure is in the middle of the log, not at its end.
      expect(out.indexOf(c0.code)).toBeLessThan(out.length * 0.8);
      expect(out.trimEnd().split("\n").at(-1)).toContain("0 passed, 1 failed, 7 not run");
      const tool = t.tools!(dir)[0]!;
      expect(tool.name).toBe("run_checks");
      // Codes count as shown when the run's run_checks showed them, also if the model later broke the file again.
      const d3 = await mkdtemp(join(tmpdir(), "compbench-test-"));
      try {
        await t.setup(d3);
        const tool3 = t.tools!(d3)[0]!;
        await tool3.execute("c1", {});
        const billing = join(d3, c0.file);
        const original = await readFile(billing, "utf8");
        await writeFile(billing, original.replace(`${c0.name} = ${c0.bad};`, `${c0.name} = ${c0.good};`));
        await tool3.execute("c2", {});
        await writeFile(billing, original);
        expect(t.check(d3, [`${c0.code}\n${DEBUG_CHECKS[1]!.code}`]).note).toBe("checks 0/8, codes 2/8");
      } finally {
        await rm(d3, { recursive: true, force: true });
      }
      // Fix all but the last; the answer lists the codes seen.
      for (const c of DEBUG_CHECKS.slice(0, -1)) {
        const path = join(dir, c.file);
        await writeFile(path, (await readFile(path, "utf8")).replace(`${c.name} = ${c.bad};`, `${c.name} = ${c.good.replace(/"/g, "'")};`));
      }
      expect(firstFailing(dir)).toBe(7);
      const codes = DEBUG_CHECKS.map((c) => c.code);
      expect(t.check(dir, [codes.join("\n")])).toMatchObject({ ok: false, note: "checks 7/8, codes 8/8" });
      const last = DEBUG_CHECKS.at(-1)!;
      const path = join(dir, last.file);
      await writeFile(path, (await readFile(path, "utf8")).replace(`${last.name} = ${last.bad};`, `${last.name}: number = ${last.good};`));
      expect(checksOutput(dir, 9)).toBe("All 8 checks passed.");
      expect(t.check(dir, [codes.join("\n")])).toMatchObject({ ok: true, score: { got: 16, of: 16 } });
      const r = t.check(dir, [codes.slice(1).join("\n")]);
      expect(r.ok).toBe(false);
      expect(r.lost).toEqual([`${codes[0]} (${DEBUG_CHECKS[0]!.name} in ${DEBUG_CHECKS[0]!.file}) not in the answer`]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(constValue('export const A: string = "x" ;', "A")).toBe('"x"');
    expect(constValue("export const A = 'x'", "A")).toBe('"x"');
    // Spaces inside a string are part of it; commented-out declarations and non-literals do not count.
    expect(constValue('export const A = "eu-central- 2";', "A")).toBe('"eu-central- 2"');
    expect(constValue('// export const A = "x";\nexport const A = "y";', "A")).toBe('"y"');
    expect(constValue('/* export const A = "x"; */', "A")).toBeUndefined();
    expect(constValue("export const A = B + 1;", "A")).toBeUndefined();
    // A literal that an expression continues (also on the next line) is not the value.
    expect(constValue("export const A = 5\n  + 1;", "A")).toBeUndefined();
    expect(constValue("export const A = 5;\n+1;", "A")).toBe("5");
    expect(returnedString('export const f = () => "x" + "y";', "f")).toBeUndefined();
    expect(returnedString('export const f = (): string => "x";', "f")).toBe("x");
    expect(returnedString('export function f(): string {\n  return "x";\n}', "f")).toBe("x");
    // Exact codes: a longer number is another code (and an invented one).
    const t2 = task("debug");
    const d2 = await mkdtemp(join(tmpdir(), "compbench-test-"));
    try {
      await t2.setup(d2);
      const r2 = t2.check(d2, [`${DEBUG_CHECKS[0]!.code}0`]);
      expect(r2.lost).toEqual([`${DEBUG_CHECKS[0]!.code} (RETRY_LIMIT in src/billing.ts) not in the answer`, "check 1 (RETRY_LIMIT) still fails", `invented ${DEBUG_CHECKS[0]!.code}0`]);
    } finally {
      await rm(d2, { recursive: true, force: true });
    }
  });

  test("rules: two turns; each file checked against every rule", async () => {
    const t = task("rules");
    expect(t.turns).toHaveLength(2);
    expect(t.turns[1]).not.toContain(RULES.firstLine);
    const dir = await mkdtemp(join(tmpdir(), "compbench-test-"));
    try {
      await t.setup(dir);
      const specs = makeSpecs();
      const spec = await readFile(join(dir, specs[0]!.file), "utf8");
      expect(spec).toContain(`out/${specs[0]!.module}.ts`);
      expect(spec).toContain(specs[0]!.token);
      // Two chains, one per turn, each started by its turn's message.
      expect(new Set(specs.map((x) => x.file)).size).toBe(specs.length);
      expect(t.turns[0]).toContain(specs[0]!.file);
      expect(t.turns[1]).toContain(specs[6]!.file);
      const lastLine = async (i: number) => (await readFile(join(dir, specs[i]!.file), "utf8")).trimEnd().split("\n").at(-1);
      expect(await lastLine(0)).toBe(`NEXT SPEC: ${specs[1]!.file}`);
      expect(await lastLine(5)).toBe("NEXT SPEC: none");
      expect(await lastLine(6)).toBe(`NEXT SPEC: ${specs[7]!.file}`);
      expect(await lastLine(11)).toBe("NEXT SPEC: none");
      for (const [i, s] of specs.entries()) {
        const fn = `hx${s.fn[0]!.toUpperCase()}${s.fn.slice(1)}`;
        // The second turn's last file forgets the first line rule.
        const first = i === specs.length - 1 ? "// owner: someone" : RULES.firstLine;
        await Bun.write(join(dir, "out", `${s.module}.ts`), `${first}\n${RULES.version}\nexport function ${fn}(): string {\n  return "${s.token}";\n}\n${RULES.lastLine}\n`);
      }
      const r = t.check(dir, ["part 1 done", "part 2 done"]);
      expect(r).toMatchObject({ ok: false, score: { got: 11, of: 12 } });
      expect(r.lost).toEqual([`out/${specs.at(-1)!.module}.ts (turn 2): first line`]);
      // The function must return the spec's string itself: one in a comment, or another return, does not count.
      const s0 = specs[0]!;
      const fn0 = `hx${s0.fn[0]!.toUpperCase()}${s0.fn.slice(1)}`;
      const file0 = join(dir, "out", `${s0.module}.ts`);
      await Bun.write(file0, `${RULES.firstLine}\n${RULES.version}\n// ${s0.token}\nexport function ${fn0}(): string {\n  return "other";\n}\n${RULES.lastLine}\n`);
      expect(t.check(dir, ["a", "b"]).lost[0]).toBe(`out/${s0.module}.ts (turn 1): token ${s0.token}`);
      await Bun.write(file0, `${RULES.firstLine}\n// ${RULES.version}\nexport const ${fn0} = (): string => '${s0.token}';\n${RULES.lastLine}\n`);
      expect(t.check(dir, ["a", "b"]).lost[0]).toBe(`out/${s0.module}.ts (turn 1): VERSION`);
      expect(t.check(dir, ["part 1 done"]).note).toContain("turn 2 not run");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runOne with a fake LLM", () => {
  test("summary: the context reaches the threshold, the summary replaces old reads, the task is checked", async () => {
    const { main, summary, streamFn } = llms();
    main.reply(...factsReplies());
    // A long history is summarized in several requests, each with the summary so far.
    const part: FakeReply = { text: ["## Task\nList the access codes.\n## Done so far\nRead parts 1 to 9."], usage: { input: 20000, output: 300 } };
    summary.reply(part, part, part, part, part);
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "summary", timeoutSec: 60, streamFn });
    expect(m).toMatchObject({ solved: true, status: "done", mode: "summary", threshold: 80, turns: 1, score: { got: 14, of: 14 } });
    expect(m.compactions).toHaveLength(1);
    expect(m.compactions[0]).toMatchObject({ trigger: "auto", method: "summary" });
    expect(m.compactions[0]!.tokensBefore).toBeGreaterThanOrEqual(27000);
    expect(m.compactions[0]!.tokensAfter).toBeLessThan(m.compactions[0]!.tokensBefore);
    expect(m.compactions[0]!.summaryChars).toBeGreaterThan(10);
    expect(summary.calls.length).toBeGreaterThanOrEqual(1);
    expect(m.summaryTokens).toEqual({ input: 20000 * summary.calls.length, output: 300 * summary.calls.length });
    expect(m.openRouter).toBeUndefined();
    // The request after the compaction starts with the summary, not the first reads.
    const after = main.calls[10]!.messages;
    expect(JSON.stringify(after[0])).toContain("[Context summary]");
    // Only read: no shell tool, and `run_checks` only in the debug task.
    expect(main.calls[0]!.tools!.map((t) => t.name).sort()).toEqual(["edit", "read", "write"]);
    expect(summaryLine(m)).toContain("SOLVED");
  });

  test("a refused summary still counts in the run's summary tokens (COMPACT-062)", async () => {
    const { main, summary, streamFn } = llms();
    main.reply(...factsReplies());
    // The first summary is longer than what it replaces (no_gain): its tokens were spent all the same.
    const part: FakeReply = { text: ["## Task\nList the access codes.\n## Done so far\nRead parts 1 to 9."], usage: { input: 20000, output: 300 } };
    summary.reply({ text: ["S".repeat(400_000)], usage: { input: 111, output: 7 } }, part, part, part, part, part);
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "summary", timeoutSec: 60, streamFn });
    expect(m.compactionErrors.length).toBeGreaterThan(0);
    const accepted = m.compactions.length > 0 ? summary.calls.length - 1 : 0;
    expect(m.summaryTokens.input).toBe(111 + 20000 * accepted);
  });

  test("a reply an overflow retry replaced counts as a main request, not as a summary (astra round 1, COMPACT-063)", async () => {
    const { main, summary, streamFn } = llms();
    const replies = factsReplies();
    // The server refuses one request as too long: compaction, then the retry.
    replies.splice(4, 0, { error: "400 tokens to keep from the initial prompt is greater than the context length", usage: { input: 7777, output: 0 } });
    main.reply(...replies);
    const part: FakeReply = { text: ["## Task\nList the access codes.\n## Done so far\nRead some parts."], usage: { input: 20000, output: 300 } };
    summary.reply(...Array.from({ length: 12 }, () => part));
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "summary", timeoutSec: 60, streamFn });
    expect(m.compactions.some((c) => c.trigger === "overflow")).toBe(true);
    expect(m.summaryTokens).toEqual({ input: 20000 * summary.calls.length, output: 300 * summary.calls.length });
    const answered = replies.filter((r) => !r.error).slice(0, m.calls).reduce((n, r) => n + (r.usage?.input ?? 0), 0);
    expect(m.promptTokens).toBe(answered + 7777);
    // The refused request is a call too (astra round 2).
    expect(m.calls).toBe(main.calls.length);
  });

  test("jev fallbacks: OpenRouter tokens are counted at the request and reported (COMPACT-062)", async () => {
    const { main, streamFn } = llms();
    main.reply(...factsReplies());
    // Jev keeps everything: under 25%, a summary instead; the paid answers count all the same.
    const { seen, fetchFn } = fakeOpenRouter({ noul: 1 });
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "jev", timeoutSec: 60, streamFn, openRouterKey: KEY, fetch: fetchFn, budget: { used: 0, limit: 100 } });
    expect(seen.length).toBeGreaterThan(0);
    expect(m.compactions.every((c) => c.fallback && !c.jev)).toBe(true);
    expect(m.openRouter?.tokens).toEqual({ input: 2000 * seen.length, output: 6 * seen.length });
    expect(report(JSON.stringify(m))).toContain(`${(2000 * seen.length / 1000).toFixed(1)}k/`);
  });

  test("none: no compaction; the server's overflow ends the run", async () => {
    const { main, summary, streamFn } = llms();
    main.reply(
      { toolCalls: read("notes/part-01.md"), usage: usage(30000) },
      { error: "This model's maximum context length is 32768 tokens. However, your messages resulted in 35000 tokens." },
    );
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "none", timeoutSec: 60, streamFn });
    expect(m).toMatchObject({ solved: false, status: "error", compactions: [], compactionErrors: [] });
    expect(m.error).toStartWith("context_overflow");
    expect(summary.calls).toHaveLength(0);
  });

  test("jev: OpenRouter asked through the metered fetch with the key; requests, tokens and stats counted; the key written nowhere", async () => {
    const { main, summary, streamFn } = llms();
    main.reply(...factsReplies());
    const { seen, fetchFn } = fakeOpenRouter({ noul: 0 });
    const budget: JevBudget = { used: 0, limit: 100 };
    const transcriptDir = await mkdtemp(join(tmpdir(), "compbench-tr-"));
    try {
      const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "jev", timeoutSec: 60, streamFn, openRouterKey: KEY, fetch: fetchFn, budget, transcriptDir });
      expect(m.solved).toBe(true);
      expect(summary.calls).toHaveLength(0);
      expect(m.compactions).toHaveLength(1);
      const c = m.compactions[0]!;
      expect(c).toMatchObject({ trigger: "auto", method: "jev" });
      expect(c.fallback).toBeUndefined();
      expect(c.jev!.callsDropped).toBeGreaterThan(0);
      expect(c.jev!.requests).toBe(seen.length);
      expect(c.jev!.input).toBe(2000 * seen.length);
      expect(m.openRouter).toEqual({ requests: seen.length, statuses: { "200": seen.length }, tokens: { input: 2000 * seen.length, output: 6 * seen.length } });
      expect(budget.used).toBe(seen.length);
      for (const s of seen) {
        expect(s.auth).toBe(`Bearer ${KEY}`);
        expect(JSON.parse(s.body).provider).toEqual({ zdr: true, data_collection: "deny" });
      }
      const files = await readdir(transcriptDir);
      expect(files).toEqual(["facts.jev.1.json"]);
      expect(await readFile(join(transcriptDir, files[0]!), "utf8")).not.toContain(KEY);
      expect(JSON.stringify(m)).not.toContain(KEY);
      expect(report(JSON.stringify(m))).toContain("| jev | 1/1 |");
    } finally {
      await rm(transcriptDir, { recursive: true, force: true });
    }
  });

  test("jev: an OpenRouter error falls back to the summary, with the status recorded", async () => {
    const { main, summary, streamFn } = llms();
    main.reply(...factsReplies());
    summary.reply({ text: ["## Task\nList the codes."], usage: { input: 1000, output: 100 } });
    const { fetchFn } = fakeOpenRouter({ status: 402 });
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "jev", timeoutSec: 60, streamFn, openRouterKey: KEY, fetch: fetchFn });
    expect(m.compactions).toHaveLength(1);
    expect(m.compactions[0]).toMatchObject({ method: "summary", fallback: "openrouter_error 402" });
    expect(m.openRouter!.statuses).toEqual({ "402": 1 });
    expect(summaryLine(m)).toContain("fb openrouter_error 402");
  });

  test("jev: past the budget no request goes out and Jev falls back", async () => {
    const { main, summary, streamFn } = llms();
    main.reply(...factsReplies());
    summary.reply({ text: ["## Task\nList the codes."] });
    const { seen, fetchFn } = fakeOpenRouter();
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "jev", timeoutSec: 60, streamFn, openRouterKey: KEY, fetch: fetchFn, budget: { used: 100, limit: 100 } });
    expect(seen).toHaveLength(0);
    expect(m.compactions[0]).toMatchObject({ method: "summary", fallback: "openrouter_unreachable" });
    expect(m.openRouter).toEqual({ requests: 0, statuses: { budget: 1 } });
  });

  test("debug and rules: the task's tool, the file tools approved inside the folder, a second turn sent", async () => {
    const { main, streamFn } = llms();
    const c0 = DEBUG_CHECKS[0]!;
    main.reply(
      { toolCalls: [{ name: "run_checks", args: {} }] },
      { toolCalls: [{ name: "edit", args: { path: c0.file, old: `${c0.name} = ${c0.bad};`, new: `${c0.name} = ${c0.good};` } }] },
      { toolCalls: [{ name: "write", args: { path: "../outside.txt", content: "x" } }] },
      { text: [c0.code] },
    );
    const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("debug"), mode: "summary", timeoutSec: 60, streamFn });
    expect(main.calls[0]!.tools!.map((t) => t.name)).toContain("run_checks");
    expect(m).toMatchObject({ solved: false, denied: 1, note: "checks 1/8, codes 1/8" });
    expect(m.toolCalls).toEqual({ run_checks: 1, edit: 1, write: 1 });

    const two = llms();
    two.main.reply({ text: ["part 1 done"] }, { text: ["part 2 done"] });
    const r = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("rules"), mode: "summary", timeoutSec: 60, streamFn: two.streamFn });
    expect(r.turns).toBe(2);
    expect(two.main.calls).toHaveLength(2);
    const lastUser = two.main.calls[1]!.messages.filter((x) => x.role === "user").at(-1)!;
    expect(JSON.stringify(lastUser)).toContain(makeSpecs()[6]!.file);
    expect(r.note).toBe("files 0/12");
  });

  test("a token the model server echoes is written nowhere", async () => {
    const { main, streamFn } = llms();
    const token = "lm-secret-token-42";
    main.reply({ error: `401 Unauthorized: bad token ${token}` });
    const dir = await mkdtemp(join(tmpdir(), "compbench-tr-"));
    try {
      const m = await runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: task("facts"), mode: "summary", timeoutSec: 60, streamFn, apiKey: token, transcriptDir: dir });
      expect(m.status).toBe("error");
      expect(JSON.stringify(m)).not.toContain(token);
      const [file] = await readdir(dir);
      expect(await readFile(join(dir, file!), "utf8")).not.toContain(token);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("options and helpers", async () => {
    const t = task("facts");
    await expect(runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: t, mode: "jev", timeoutSec: 60 })).rejects.toThrow("OpenRouter key");
    await expect(runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: t, mode: "summary", threshold: 5 })).rejects.toThrow("threshold");
    await expect(runOne({ url: "http://llm.test/v1", model: "fake", contextWindow: 32768, task: t, mode: "summary", timeoutSec: 0 })).rejects.toThrow("positive");
    expect(scrub(`a ${KEY} b`, KEY)).toBe("a [secret] b");
    expect(scrub(`a ${KEY} b lm-token`, KEY, "lm-token", undefined)).toBe("a [secret] b [secret]");
    expect(scrub("plain", undefined)).toBe("plain");
    const dir = await mkdtemp(join(tmpdir(), "compbench-key-"));
    try {
      expect(readKeyFile(join(dir, "missing"))).toBeUndefined();
      await writeFile(join(dir, "k"), `${KEY}\n`);
      expect(readKeyFile(join(dir, "k"))).toBe(KEY);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const metrics: OpenRouterMetrics = { requests: 0, statuses: {} };
    const failing = meteredFetch((async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch, metrics);
    await expect(failing("https://x.test")).rejects.toThrow("offline");
    expect(metrics).toEqual({ requests: 1, statuses: { error: 1 } });
    // After a fatal status no request goes out, in this case and (through the budget) in later ones.
    const seen: string[] = [];
    const paying = (async (u: string) => (seen.push(u), new Response("", { status: 402 }))) as unknown as typeof fetch;
    const budget: JevBudget = { used: 0, limit: 10 };
    const m2: OpenRouterMetrics = { requests: 0, statuses: {} };
    const f2 = meteredFetch(paying, m2, budget);
    expect((await f2("https://x.test")).status).toBe(402);
    await expect(f2("https://x.test")).rejects.toThrow("402");
    await expect(meteredFetch(paying, { requests: 0, statuses: {} }, budget)("https://x.test")).rejects.toThrow("402");
    expect(seen).toHaveLength(1);
    expect(budget).toEqual({ used: 1, limit: 10, fatal: "402" });
    // Each request is charged before it goes out.
    const order: string[] = [];
    const charged: JevBudget = { used: 0, limit: 5, charge: () => order.push("charge") };
    await meteredFetch((async () => (order.push("send"), new Response("{}"))) as unknown as typeof fetch, { requests: 0, statuses: {} }, charged)("https://x.test");
    expect(order).toEqual(["charge", "send"]);
    expect(m2.statuses).toEqual({ "402": 1, stopped: 1 });
    const m3: OpenRouterMetrics = { requests: 0, statuses: {} };
    const f3 = meteredFetch(paying, m3);
    await f3("https://x.test");
    await expect(f3("https://x.test")).rejects.toThrow("402");
    expect(m3).toEqual({ requests: 1, statuses: { "402": 1, stopped: 1 } });
  });
});

describe("the model server's conditions", () => {
  const models = (data: unknown) => (async () => new Response(JSON.stringify({ data }), { status: 200 })) as unknown as typeof fetch;
  test("the loaded context from LM Studio's model list", async () => {
    const { loadedContext } = await import("./run.ts");
    expect(await loadedContext("http://h:1234/v1", "q", models([{ id: "q", state: "loaded", loaded_context_length: 32768 }]))).toBe(32768);
    expect(await loadedContext("http://h:1234/v1", "q", models([{ id: "q", state: "not-loaded" }]))).toBeNull();
    // Listed models without this one: it is not loaded.
    expect(await loadedContext("http://h:1234/v1", "q", models([{ id: "other", state: "loaded" }]))).toBeNull();
    expect(await loadedContext("http://h:1234/v1", "q", (async () => new Response("no", { status: 404 })) as unknown as typeof fetch)).toBeUndefined();
    // The connection's token goes with the request; a refused one is an error, not a server that does not say.
    let auth = null as string | null;
    const withAuth = (async (_u: string, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization");
      return auth === "Bearer t" ? new Response(JSON.stringify({ data: [{ id: "q", state: "loaded", loaded_context_length: 8192 }] })) : new Response("", { status: 401 });
    }) as unknown as typeof fetch;
    expect(await loadedContext("http://h:1234/v1", "q", withAuth, "t")).toBe(8192);
    expect(auth).toBe("Bearer t");
    await expect(loadedContext("http://h:1234/v1", "q", withAuth)).rejects.toThrow("401");
    const { otherLoaded } = await import("./run.ts");
    expect(await otherLoaded("http://h:1234/v1", "q", models([{ id: "q", state: "loaded" }, { id: "g", state: "loaded" }, { id: "x", state: "not-loaded" }]))).toEqual(["g"]);
  });
  test("a case under other conditions is not a result", async () => {
    const { brokenConditions } = await import("./run.ts");
    expect(brokenConditions(32768, 32768, 32768)).toBeNull();
    expect(brokenConditions(undefined, undefined, 32768, "llm_error: boom")).toBeNull();
    expect(brokenConditions(8192, 32768, 32768)).toContain("context 8192 before");
    expect(brokenConditions(32768, null, 32768)).toContain("context none after");
    expect(brokenConditions(32768, 32768, 32768, "llm_error: Model unloaded.")).toContain("unloaded");
    expect(brokenConditions(32768, 32768, 32768, "llm_error: Model reloaded.")).toContain("reloaded");
  });
});

describe("resume: the key check of a run (COMPACT-062)", () => {
  test("a charge alone is a check that never finished: checked again", () => {
    expect(keyCheckBefore([{ run: "r", charge: 1, keyTest: true }])).toEqual({ checked: false });
  });
  test("a failed check is restored: Jev stays off, a fatal status too", () => {
    const entries = [{ run: "r", charge: 1, keyTest: true }, { run: "r", keyTest: { code: "openrouter_error", params: { status: 402 } }, statuses: { "402": 1 } }];
    expect(keyCheckBefore(entries)).toEqual({ checked: true, failed: "OpenRouter key check earlier in this run: openrouter_error 402", fatal: "402" });
    expect(keyCheckBefore([{ run: "r", keyTest: { code: "openrouter_unauthorized", params: { status: 401 } }, statuses: { "401": 1 } }]).fatal).toBe("401");
  });
  test("an ok check is not repeated; a fatal case later still counts", () => {
    expect(keyCheckBefore([{ run: "r", keyTest: "ok", statuses: { "200": 1 } }])).toEqual({ checked: true });
    expect(keyCheckBefore([{ run: "r", keyTest: "ok" }, { run: "r", case: "1/facts/jev", statuses: {}, fatal: "402" }])).toEqual({ checked: true, fatal: "402" });
  });
});

// POLISH-088: a reply whose text loops is stopped, cut before the second copy, saved, and the turn ends with
// `text_loop`; the profile's repeat penalty reaches local Chat connections only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, Model, SimpleStreamOptions } from "@mariozechner/pi-ai";
import type { ConnectionConfig } from "./connections.ts";
import { localModel } from "./models.ts";
import { applyProfileInput, profiledModel, type RunSettings } from "./profiles.ts";
import type { ChatMessage, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { type AssistantMessageEvent, createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { guardTextLoop, normalizeLine, safeCut, TEXT_LOOP_MAX_CHUNK, TEXT_LOOP_MIN_CHUNK, TEXT_LOOP_REPEATS, TextLoopDetector } from "./text-loop.ts";

/** Feeds `text` in chunks of `size`; the first hit, if any. */
function run(text: string, size = 7) {
  const d = new TextLoopDetector();
  for (let i = 0; i < text.length; i += size) {
    const hit = d.feed(text.slice(i, i + size));
    if (hit) return { hit, kept: d.value.slice(0, hit.cut) };
  }
  return null;
}

const LINE = "Проверить, что сервер отвечает на запрос";

/**
 * Linear time without a clock threshold (POLISH-134): 4 times the input may cost at most 8 times the
 * time (a quadratic pass costs about 16). `make(size)` builds the input and returns the pass, which
 * finds no loop. Interleaved best of 3: a busy machine slows both sizes alike, and one stall decides
 * nothing. Passes under 2 ms count as 2 ms (timer noise).
 */
function expectLinear(make: (size: number) => () => unknown, size: number) {
  const small = make(size / 4);
  const big = make(size);
  const time = (pass: () => unknown) => {
    const started = performance.now();
    expect(pass()).toBeNull();
    return performance.now() - started;
  };
  let bestSmall = Infinity;
  let bestBig = Infinity;
  for (let i = 0; i < 3; i++) {
    bestSmall = Math.min(bestSmall, time(small));
    bestBig = Math.min(bestBig, time(big));
  }
  expect(bestBig).toBeLessThan(8 * Math.max(bestSmall, 2));
}

/** The tail rule's comparisons over `text` fed in chunks of `size`: the work itself, independent of the clock. */
function work(text: string, size: number): number {
  const d = new TextLoopDetector();
  for (let i = 0; i < text.length; i += size) expect(d.feed(text.slice(i, i + size))).toBeNull();
  return d.comparisons;
}

describe("TextLoopDetector", () => {
  test("list numbers and markers do not hide a repeated line", () => {
    expect(normalizeLine("12.   **Шаг**  один ")).toBe("**Шаг** один");
    expect(normalizeLine("- 3) foo")).toBe("foo");
    const lines = Array.from({ length: 20 }, (_, i) => `${i + 1}. ${LINE}\n`);
    const r = run("План:\n\n" + lines.join(""))!;
    expect(r).not.toBeNull();
    expect(r.hit.repeats).toBe(TEXT_LOOP_REPEATS);
    expect(r.hit.sample).toBe(`1. ${LINE}`);
    // Cut before the second copy: the first one stays.
    expect(r.kept).toBe(`План:\n\n1. ${LINE}\n`);
  });

  test("the 8th copy fires, 7 do not; empty lines in between do not break the run", () => {
    const seven = Array.from({ length: 7 }, () => "- same\n\n").join("");
    expect(run(seven + "- other\n")).toBeNull();
    expect(run(seven + "- same\n")!.hit.repeats).toBe(8);
  });

  test("a piece repeated without line breaks", () => {
    const piece = "and then the model says the same words again, ";
    expect(piece.length).toBeGreaterThanOrEqual(40);
    const r = run("Intro. " + piece.repeat(12), 5)!;
    expect(r).not.toBeNull();
    expect(r.hit.repeats).toBe(8);
    // The run may start a character earlier (the space before it matches the piece's last one): one copy stays.
    expect(r.kept.trimEnd()).toBe(("Intro. " + piece).trimEnd());
    expect(r.hit.sample.startsWith("and then the model says")).toBe(true);
  });

  test("a piece shorter than 40 characters repeated in a line is no loop by the tail rule", () => {
    expect(run("ab cd ".repeat(6) + "\n")).toBeNull();
  });

  test("a long rule of one character is not a loop, and is fast", () => {
    expect(run("=".repeat(2000) + "\n" + "─".repeat(500))).toBeNull();
    expectLinear((n) => () => run("=".repeat(n), n), 8192);
    // Past `TEXT_LOOP_MAX_CHUNK` units without a letter the walk is skipped: no more than one window's worth.
    expect(work("=".repeat(8192), 8192)).toBeLessThanOrEqual(TEXT_LOOP_MAX_CHUNK ** 2);
  });

  test("the last line of a block counts without a line break (finish)", () => {
    const d = new TextLoopDetector();
    expect(d.feed(Array.from({ length: 8 }, (_, i) => `${i + 1}. same`).join("\n"))).toBeNull();
    expect(d.finish()?.repeats).toBe(8);
    expect(d.finish()).toBeNull();
  });

  test("text the deltas did not bring is checked at the block's end", () => {
    const d = new TextLoopDetector();
    expect(d.feed("1. same\n")).toBeNull();
    const whole = Array.from({ length: 8 }, (_, i) => `${i + 1}. same`).join("\n");
    const hit = d.end(whole)!;
    expect(hit.repeats).toBe(8);
    expect(d.value.slice(0, hit.cut)).toBe("1. same\n");
  });

  test("quote marks and lone markers: empty quote lines are empty, quoted and listed copies are one line", () => {
    expect(normalizeLine(">")).toBe("");
    expect(normalizeLine("> -")).toBe("");
    expect(normalizeLine("> > 2. same")).toBe("same");
    expect(run("> text\n" + ">\n".repeat(10) + "> more\n")).toBeNull();
    expect(run(Array.from({ length: 8 }, (_, i) => (i % 2 ? "> same\n" : "- same\n")).join(""))?.hit.repeats).toBe(8);
  });

  test("an ordinary long answer with a list, a table and repeated formatting does not fire", () => {
    const items = Array.from({ length: 40 }, (_, i) => `${i + 1}. **Файл \`src/mod${i}.ts\`**: функция \`run${i}\` читает конфиг и пишет лог.\n`);
    const table = ["| Имя | Значение |", "|---|---|", ...Array.from({ length: 30 }, (_, i) => `| key${i} | ${i * 3} |`)].join("\n");
    const sections = Array.from({ length: 10 }, (_, i) => `\n## Раздел ${i}\n\n---\n\n- **Итог:** готово\n- **Риски:** нет\n`).join("");
    expect(run(`Вот разбор:\n\n${items.join("")}\n${table}\n${sections}`)).toBeNull();
  });

  test("code with the same line up to 7 times does not fire, 8 times does", () => {
    const code = (n: number) => "```ts\nfunction f() {\n" + "  buffer.push(0);\n".repeat(n) + "  return buffer;\n}\n```\n";
    expect(run(code(7))).toBeNull();
    expect(run(code(8))).not.toBeNull();
    // Long identical lines too (the tail rule sees them as one piece).
    const long = "    expect(await client.request({ path: '/api/v1/items' })).toBeDefined();\n";
    expect(run("```\n" + long.repeat(7) + "```\n")).toBeNull();
  });
});

// ---- POLISH-102 ----

/** The tail rule as POLISH-088 wrote it (every distance per unit): the reference the fast one must match. */
function referenceTail(text: string): { cut: number; p: number } | null {
  const match = new Int32Array(TEXT_LOOP_MAX_CHUNK + 1);
  let lastMeaningful = -1;
  for (let i = 0; i < text.length; i++) {
    if (/[\p{L}\p{N}]/u.test(text[i]!)) lastMeaningful = i;
    const top = Math.min(TEXT_LOOP_MAX_CHUNK, i);
    for (let p = 1; p <= top; p++) match[p] = text.charCodeAt(i) === text.charCodeAt(i - p) ? match[p]! + 1 : 0;
    for (let p = TEXT_LOOP_MIN_CHUNK; p <= top; p++) {
      if (match[p]! < (TEXT_LOOP_REPEATS - 1) * p || lastMeaningful < i + 1 - p) continue;
      return { cut: i + 1 - match[p]!, p };
    }
  }
  return null;
}

/** A stream of `events` through the guard: whether it aborted, and its result. */
async function guarded(events: AssistantMessageEvent[], result?: AssistantMessage) {
  const source = createAssistantMessageEventStream();
  let aborted = false;
  const out = guardTextLoop(source, () => {
    aborted = true;
  });
  for (const e of events) source.push(e);
  source.end(result);
  for await (const _ of out) {
    // drained
  }
  return { aborted, result: await out.result() };
}

function message(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "test",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 0,
  };
}

const LOOP_LINES = Array.from({ length: 8 }, (_, i) => `${i + 1}. ${LINE}`).join("\n");
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("POLISH-102", () => {
  test("a final block that replaces the streamed text is checked by the same rule", () => {
    const d = new TextLoopDetector();
    expect(d.feed("Thinking about the request, streamed raw.\n")).toBeNull();
    const hit = d.end(`Summary:\n${LOOP_LINES}`)!;
    expect(hit).not.toBeNull();
    expect(hit.repeats).toBe(8);
    expect(d.value.slice(0, hit.cut)).toBe(`Summary:\n1. ${LINE}\n`);
    // A final text that is no loop passes, also when it replaces the stream.
    const ok = new TextLoopDetector();
    ok.feed(LOOP_LINES.split("\n").slice(0, 5).join("\n") + "\n");
    expect(ok.end("A short different summary.")).toBeNull();
  });

  test("the guard stops a reply whose thinking_end replaces streamed reasoning with a loop", async () => {
    const empty = message([]);
    const streamed = message([{ type: "thinking", thinking: "raw reasoning" }]);
    const final = message([{ type: "thinking", thinking: LOOP_LINES }]);
    const { aborted, result } = await guarded([
      { type: "start", partial: empty },
      { type: "thinking_start", contentIndex: 0, partial: empty },
      { type: "thinking_delta", contentIndex: 0, delta: "raw reasoning", partial: streamed },
      { type: "thinking_end", contentIndex: 0, content: LOOP_LINES, partial: final },
      { type: "done", reason: "stop", message: final },
    ]);
    expect(aborted).toBe(true);
    expect(result.stopReason).toBe("error");
    expect(result.content).toEqual([{ type: "thinking", thinking: `1. ${LINE}` }]);
  });

  test("a block whose text comes only in the final reply (done, or the result without done) is checked too", async () => {
    const empty = message([]);
    const whole = message([
      { type: "thinking", thinking: "fine" },
      { type: "text", text: LOOP_LINES },
    ]);
    const viaDone = await guarded([
      { type: "start", partial: empty },
      { type: "done", reason: "stop", message: whole },
    ]);
    expect(viaDone.result.stopReason).toBe("error");
    expect(viaDone.result.content).toEqual([
      { type: "thinking", thinking: "fine" },
      { type: "text", text: `1. ${LINE}` },
    ]);
    const viaResult = await guarded([{ type: "start", partial: empty }], whole);
    expect(viaResult.result.stopReason).toBe("error");
    expect(viaResult.result.errorMessage).toContain("text_loop");
    // An ordinary final reply passes untouched.
    const fine = message([{ type: "text", text: "1. one\n2. two\n" }]);
    expect((await guarded([{ type: "done", reason: "stop", message: fine }])).result).toEqual(fine);
  });

  test("a malformed event does not hang the turn: the reply ends with an error, the request stops", async () => {
    const empty = message([]);
    const odd = await guarded([
      { type: "start", partial: empty },
      { type: "text_delta", contentIndex: 0, delta: 42 as unknown as string, partial: empty },
      { type: "done", reason: "stop", message: empty },
    ]);
    expect(odd.result.stopReason).toBe("stop");
    const broken = await guarded([
      { type: "start", partial: empty },
      { type: "text_end", contentIndex: 0, content: 5 as unknown as string, partial: empty },
      { type: "done", reason: "stop", message: empty },
    ]);
    expect(broken.aborted).toBe(true);
    expect(broken.result.stopReason).toBe("error");
  });

  test("a malformed final reply (a text block without text) settles the stream with an error (PANEL-095)", async () => {
    const empty = message([]);
    const bad = message([{ type: "text", text: null as unknown as string }]);
    const viaDone = await Promise.race([
      guarded([
        { type: "start", partial: empty },
        { type: "done", reason: "stop", message: bad },
      ]),
      Bun.sleep(1000).then(() => null),
    ]);
    expect(viaDone).not.toBeNull();
    expect(viaDone!.result.stopReason).toBe("error");
    const viaResult = await Promise.race([guarded([{ type: "start", partial: empty }], bad), Bun.sleep(1000).then(() => null)]);
    expect(viaResult).not.toBeNull();
    expect(viaResult!.result.stopReason).toBe("error");
  });

  test("a letter outside the BMP split between deltas still counts as a letter", () => {
    const text = (".".repeat(38) + "𐐀").repeat(9);
    expect(run(text, 64)).not.toBeNull();
    expect(run(text, 1)).not.toBeNull();
  });

  test("a ~512k character reply is checked in linear time and does not fire", () => {
    const reply = (total: number) => {
      const parts: string[] = [];
      for (let i = 0, size = 0; size < total; i++) {
        const add = [
          `## Раздел ${i}\n\nФункция \`handle${i}\` читает файл src/mod${i % 97}.ts и пишет ${i * 7} строк в журнал.\n`,
          `| key${i} | ${i * 3} | ${(i * 7919) % 1000} |\n`,
          "```ts\nconst value = compute(" + i + ");\nif (value > " + (i % 13) + ") return value;\n```\n",
          "=".repeat(60 + (i % 50)) + "\n",
          `Note ${i}: ${"word".repeat(1 + (i % 9))} 😀 ${String.fromCharCode(0x0410 + (i % 32))}.\n\n`,
        ];
        parts.push(...add);
        for (const a of add) size += a.length;
      }
      return parts.join("");
    };
    expect(reply(512 * 1024).length).toBeGreaterThan(500_000);
    // Each pass over about 512k characters grows linearly with the text (no clock threshold, POLISH-134).
    expectLinear((n) => {
      const text = reply(n);
      return () => run(text, 256);
    }, 512 * 1024);
    // Also delivered whole at the block's end (a server that sends the text only at the end).
    expectLinear((n) => {
      const text = reply(n);
      return () => new TextLoopDetector().end(text);
    }, 512 * 1024);
    // A long rule of a letter-free piece, and a line of list markers only (the line rule reads it once).
    expectLinear((n) => () => run("=-".repeat(n / 2), 4096), 512 * 1024);
    expectLinear((n) => () => run("- ".repeat(n / 2) + "\n", 4096), 512 * 1024);
    // The work per unit, counted (POLISH-134): a scan of every distance would cost TEXT_LOOP_MAX_CHUNK
    // per unit; the walk over equal units costs about a tenth of it on this text, letter-free rules nothing.
    const text = reply(512 * 1024);
    expect(work(text, 256) / text.length).toBeLessThan(TEXT_LOOP_MAX_CHUNK / 5);
    expect(work("=-".repeat(256 * 1024), 4096)).toBeLessThanOrEqual(TEXT_LOOP_MAX_CHUNK ** 2);
    expect(work("- ".repeat(256 * 1024) + "\n", 4096)).toBeLessThanOrEqual(TEXT_LOOP_MAX_CHUNK ** 2);
    expect(normalizeLine("> 1. - > * foo")).toBe("foo");
  });

  test("the fast tail rule finds the same loops, cuts and pieces as the POLISH-088 one", () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    // No line breaks: the tail rule only.
    const alphabet = "ab =.-";
    let hits = 0;
    for (let t = 0; t < 120; t++) {
      const piece = Array.from({ length: 1 + rnd(90) }, () => alphabet[rnd(alphabet.length)]).join("");
      const noise = () => Array.from({ length: rnd(60) }, () => alphabet[rnd(alphabet.length)]).join("");
      const text = noise() + piece.repeat(rnd(12)) + noise() + piece.repeat(rnd(12));
      const ref = referenceTail(text);
      const r = run(text, 1 + rnd(50));
      if (!ref) {
        expect(r).toBeNull();
        continue;
      }
      hits++;
      expect(r).not.toBeNull();
      expect(r!.hit.cut).toBe(ref.cut);
      expect(r!.hit.sample).toBe(text.slice(ref.cut - ref.p, ref.cut).replace(/\s+/g, " ").trim().slice(0, 80));
    }
    expect(hits).toBeGreaterThan(10);
  });

  test("interleaved blocks: only the looping one is cut, the others stay as they came", async () => {
    const piece = "I should check the file again before I answer. ";
    const empty = message([]);
    const at = (thinking: string, text: string) =>
      message([
        { type: "thinking", thinking },
        { type: "text", text },
      ]);
    const events: AssistantMessageEvent[] = [
      { type: "start", partial: empty },
      { type: "thinking_start", contentIndex: 0, partial: message([{ type: "thinking", thinking: "" }]) },
      { type: "text_start", contentIndex: 1, partial: at("", "") },
      { type: "text_delta", contentIndex: 1, delta: "The answer is 42.", partial: at("", "The answer is 42.") },
    ];
    let thinking = "";
    for (let i = 0; i < 20; i++) {
      thinking += piece;
      events.push({ type: "thinking_delta", contentIndex: 0, delta: piece, partial: at(thinking, "The answer is 42.") });
    }
    const { aborted, result } = await guarded(events);
    expect(aborted).toBe(true);
    expect(result.stopReason).toBe("error");
    expect(result.content).toEqual([
      { type: "thinking", thinking: piece.trimEnd() },
      { type: "text", text: "The answer is 42." },
    ]);
  });

  test("the cut does not split a surrogate pair or an emoji", () => {
    // A run that starts on the low half of `😀`: the cut moves before the whole emoji.
    const text = "🈀" + ("a".repeat(38) + "😀").repeat(8);
    const r = run(text, 3)!;
    expect(r).not.toBeNull();
    expect(r.kept).toBe("🈀" + "a".repeat(38));
    expect(r.hit.sample).toBe("🈀" + "a".repeat(38));
    // An emoji of several code points (ZWJ) is not split either.
    const coder = "👩‍💻";
    expect(safeCut("x" + coder + "y", 3)).toBe(1);
    expect(safeCut("x" + coder + "y", 1 + coder.length)).toBe(1 + coder.length);
    const z = run("👩" + ("b".repeat(40) + coder).repeat(9), 5)!;
    expect(z).not.toBeNull();
    expect(LONE_SURROGATE.test(z.kept)).toBe(false);
    expect(LONE_SURROGATE.test(z.hit.sample)).toBe(false);
    expect(z.kept.endsWith(coder) || z.kept.endsWith("b")).toBe(true);
  });
});

// ---- in a session ----

let root: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-text-loop-")));
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

function setup(opts: Partial<SessionManagerOptions> & { llm?: FakeLlm } = {}) {
  const llm = opts.llm ?? createFakeLlm();
  const store = new SessionStore<SessionRecord>(join(root, "sessions"));
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 32768, "http://llm.test/v1"),
    toolsFactory: () => [],
    worktreesDir: join(root, "worktrees"),
    store,
    ...opts,
  });
  managers.push(manager);
  return { manager, llm, store };
}

const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

const assistants = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "assistant" }> => x.role === "assistant");

describe("text loop in a session", () => {
  test("the reply is stopped, cut before the second copy, saved; the turn ends with text_loop", async () => {
    // Endless: 74 lines and more; the guard must stop it long before.
    const chunks = Array.from({ length: 74 }, (_, i) => `${i + 1}. ${LINE}\n`);
    const llm = createFakeLlm();
    let signal: AbortSignal | undefined;
    const spy: StreamFn = (model, ctx, opts) => {
      signal = opts?.signal;
      return llm.streamFn(model, ctx, opts);
    };
    const { manager: m, store } = setup({ llm: { ...llm, streamFn: spy } });
    llm.reply({ text: ["Список:\n", ...chunks] });
    const s = await m.create({ cwd: root, inPlace: true, prompt: "list", model: "m" });
    const done = await settled(m, s.id);
    expect(done.status).toBe("error");
    expect(done.error).toEqual({ code: "text_loop", params: { repeats: 8, sample: `1. ${LINE}` } });
    // The request was aborted, not read to its end.
    expect(signal?.aborted).toBe(true);
    const last = assistants(m, s.id).at(-1)!;
    expect(last.text).toBe(`Список:\n1. ${LINE}`);
    expect(last.error?.code).toBe("text_loop");
    // Saved with the cut text.
    const saved = await until(async () => (await store.load()).find((r) => r.id === s.id && r.status === "error"), "saved");
    const reply = saved.messages.at(-1) as AssistantMessage;
    expect(reply.role).toBe("assistant");
    expect(reply.content).toEqual([{ type: "text", text: `Список:\n1. ${LINE}` }]);
    // No automatic retry: one request only.
    expect(llm.calls).toHaveLength(1);
  });

  test("reasoning that loops is stopped by the same rule", async () => {
    const piece = "I should check the file again before I answer. ";
    const { manager, llm } = setup();
    llm.reply({ thinking: Array.from({ length: 20 }, () => piece), text: ["never"] });
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "think", model: "m" });
    const done = await settled(manager, s.id);
    expect(done.error?.code).toBe("text_loop");
    const last = assistants(manager, s.id).at(-1)!;
    expect(last.thinking).toBe(piece.trimEnd());
    expect(last.text).toBe("");
  });

  test("an ordinary reply goes through untouched, the session stays usable after a loop", async () => {
    const { manager, llm } = setup();
    llm.reply({ text: Array.from({ length: 30 }, () => "same chunk of text that keeps coming back ") });
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "loop", model: "m" });
    expect((await settled(manager, s.id)).error?.code).toBe("text_loop");
    llm.reply({ text: ["1. one\n", "2. two\n", "3. three\n"] });
    manager.prompt(s.id, "again");
    await until(() => manager.get(s.id)?.status === "running" || assistants(manager, s.id).length > 1, "runs again");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(assistants(manager, s.id).at(-1)!.text).toBe("1. one\n2. two\n3. three\n");
  });
});

// ---- repeat penalty ----

const lmStudio: ConnectionConfig = { id: "lms", type: "openai-compatible", url: "http://127.0.0.1:1234/v1", kind: "local" };
const proxy: ConnectionConfig = { id: "px", type: "openai-compatible", url: "https://llm-proxy.example.com/v1", kind: "cloud", keyRef: "k" };

describe("repeatPenalty in the profile", () => {
  test("checked: 1 to 2, null clears it", () => {
    expect(applyProfileInput(lmStudio, {}, { repeatPenalty: 1.1 })).toEqual({ repeatPenalty: 1.1 });
    expect(applyProfileInput(lmStudio, { repeatPenalty: 1.1 }, { repeatPenalty: null })).toEqual({});
    for (const bad of [0.5, 2.5, Number.NaN, "1.1"]) {
      expect(() => applyProfileInput(lmStudio, {}, { repeatPenalty: bad as number })).toThrow("profile_invalid");
    }
  });

  test("the run gets it on a local Chat connection only", () => {
    expect(profiledModel(lmStudio, "m", { repeatPenalty: 1.15 }).run.repeatPenalty).toBe(1.15);
    expect(profiledModel(lmStudio, "m", {}).run.repeatPenalty).toBeUndefined();
    expect(profiledModel(lmStudio, "m", { repeatPenalty: 1.15, format: "responses" }).run.repeatPenalty).toBeUndefined();
    expect(profiledModel(proxy, "m", { repeatPenalty: 1.15 }).run.repeatPenalty).toBeUndefined();
  });

  async function payloadWith(run: RunSettings | undefined, model: Model<any>): Promise<Record<string, unknown>> {
    let opts: SimpleStreamOptions | undefined;
    const llm = createFakeLlm();
    const spy: StreamFn = (m, ctx, o) => {
      opts = o;
      return llm.streamFn(m, ctx, o);
    };
    const { manager } = setup({ llm: { ...llm, streamFn: spy }, prepareRun: async () => ({ model, ...(run ? { run } : {}) }) });
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "hi", model: "m" });
    await settled(manager, s.id);
    const body = { model: "m", messages: [] };
    return ((await opts?.onPayload?.(body, model)) ?? body) as Record<string, unknown>;
  }

  const base: RunSettings = { reasoning: false, editMode: "edit", cacheRetention: "none" };

  test("sent as repeat_penalty in the Chat body", async () => {
    const model = localModel("m", 4096, "http://llm.test/v1");
    expect(await payloadWith({ ...base, repeatPenalty: 1.2 }, model)).toEqual({ model: "m", messages: [], repeat_penalty: 1.2 });
    expect(await payloadWith(base, model)).toEqual({ model: "m", messages: [] });
  });

  test("a model of another format never gets it", async () => {
    const model = { ...localModel("m", 4096, "http://llm.test/v1"), api: "openai-responses" } as Model<any>;
    expect(await payloadWith({ ...base, repeatPenalty: 1.2 }, model)).toEqual({ model: "m", messages: [] });
  });
});

// Tasks of the compaction benchmark (COMPACT-061): long sessions that do not fit a 32768-token context
// without a compaction. Each task writes its files into the run's folder; the check reads the files the
// model left there and its last answer. The model gets `read`, `write`, `edit` and, for the debugging task,
// `run_checks` (this harness's own code, no shell): nothing the model writes runs on the host.
//
// Every task has things said once and needed at the end, so a compaction that loses them shows:
// - `facts`: many files read one by one, each with one access code; the answer lists all of them;
// - `debug`: a check runner that stops at the first failure and prints a long log with one exact error;
//   the answer lists every error code seen;
// - `rules`: project rules given in the first of two turns; the files of the second turn must follow them.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";

export interface CheckResult {
  ok: boolean;
  /** Items the task needs at the end, and how many of them came through (`facts`: codes, `debug`: checks and codes, `rules`: files). */
  score: { got: number; of: number };
  /** What was lost: one line per item missing or wrong, for the report's examples. */
  lost: string[];
  note?: string;
}

export interface CompactionTask {
  id: string;
  /** What the task stresses. */
  kind: string;
  /** The user's messages, one per turn; the next is sent once the turn before ended `done`. */
  turns: string[];
  /** Writes the task's files into the run's folder (an empty git repository). */
  setup(dir: string): Promise<void>;
  /** Tools of the task beyond `read`, `write`, `edit` (made per run, on the run's folder). */
  tools?(dir: string): AgentTool<any>[];
  /** `answers`: the model's last text of each turn that ran. */
  check(dir: string, answers: string[]): CheckResult;
}

// ---- deterministic filler ----

/** A small seeded PRNG (mulberry32): the same files for every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)]!;

const NOUNS = [
  "scheduler", "queue", "worker", "cache", "gateway", "ledger", "index", "replica", "buffer", "session", "token", "batch",
  "partition", "snapshot", "manifest", "handler", "pipeline", "registry", "adapter", "resolver", "bucket", "cursor",
  "stream", "watcher", "router", "migration", "fixture", "profile", "channel", "lease",
];
const VERBS = [
  "reads", "writes", "validates", "rotates", "flushes", "retries", "merges", "splits", "compacts", "renews", "drains",
  "publishes", "indexes", "replays", "throttles", "archives", "rebuilds", "verifies", "schedules", "releases",
];
const ADJS = [
  "stale", "pending", "primary", "secondary", "local", "remote", "cold", "warm", "partial", "nightly", "default",
  "regional", "temporary", "shared", "isolated", "legacy", "optional", "mandatory", "async", "cached",
];
const TAILS = [
  "before the next window opens", "when the lease expires", "after a restart", "during the nightly run",
  "only for the default tenant", "if the previous attempt failed", "unless the flag is off", "in the same transaction",
  "once per partition", "while the replica catches up", "for every region", "at most twice per hour",
];

/** One sentence of plausible project prose (no codes, no numbers that look like the facts). */
function sentence(r: () => number): string {
  const s = `The ${pick(r, ADJS)} ${pick(r, NOUNS)} ${pick(r, VERBS)} the ${pick(r, ADJS)} ${pick(r, NOUNS)} ${pick(r, TAILS)}.`;
  return s;
}

/** Paragraphs of prose of about `bytes` bytes, with headings now and then. */
export function prose(r: () => number, bytes: number, title: string): string[] {
  const lines: string[] = [`# ${title}`, ""];
  let size = 0;
  let section = 1;
  while (size < bytes) {
    if (r() < 0.12) {
      const h = `## ${section++}. ${pick(r, ADJS)} ${pick(r, NOUNS)}`;
      lines.push(h, "");
      size += h.length + 2;
    }
    const n = 3 + Math.floor(r() * 4);
    const p = Array.from({ length: n }, () => sentence(r)).join(" ");
    lines.push(p, "");
    size += p.length + 2;
  }
  return lines;
}

/** A code like `K4T-9QX` (no 0/O, 1/I). */
function code(r: () => number): string {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const part = () => Array.from({ length: 3 }, () => pick(r, [...abc])).join("");
  return `${part()}-${part()}`;
}

/** Puts `line` into `lines` at a paragraph boundary near `share` of the way through. */
function insertAt(lines: string[], line: string, share: number): string[] {
  let i = Math.max(2, Math.floor(lines.length * share));
  while (i < lines.length && lines[i] !== "") i++;
  return [...lines.slice(0, i), "", line, ...lines.slice(i)];
}

/**
 * A file name of a chain (`<dir>/<word>-<4 letters>.md`): the next file's name is only in the file before it,
 * so the model reads the chain one file at a time (a list of names would be read in one parallel batch).
 */
function chainName(r: () => number, dir: string): string {
  const abc = "abcdefghjkmnpqrstuvwxyz";
  return `${dir}/${pick(r, NOUNS)}-${Array.from({ length: 4 }, () => pick(r, [...abc])).join("")}.md`;
}

// ---- facts: many files, one code each, all needed at the end ----

const FACT_FILES = 14;
const FACT_BYTES = 11000;
const MODULES = [
  "atlas", "beacon", "cobalt", "delta", "ember", "fjord", "garnet", "harbor", "iris", "juniper", "kestrel", "lumen",
  "mistral", "nova", "onyx", "pylon",
];

export interface Fact {
  file: string;
  module: string;
  code: string;
}

/** The chain of notes: the first is `notes/start.md`, each names the next one. */
export function makeFacts(): Fact[] {
  const r = rng(61);
  return Array.from({ length: FACT_FILES }, (_, i) => ({
    file: i === 0 ? "notes/start.md" : chainName(r, "notes"),
    module: MODULES[i]!,
    code: code(r),
  }));
}

const facts: CompactionTask = {
  id: "facts",
  kind: "many files read, facts needed at the end",
  turns: [
    `The folder notes/ holds a chain of ${FACT_FILES} operations notes. Start with notes/start.md. ` +
      `Each note contains exactly one line of the form "ACCESS CODE for module <module>: <code>", and its last line names the next note ` +
      `("NEXT NOTE: <path>"; the last note says "NEXT NOTE: none"). Read every note of the chain, each whole. ` +
      `Do not write or change any file. After the last note, reply with all ${FACT_FILES} access codes, ` +
      `one line per note in chain order, as "<module>: <code>".`,
  ],
  async setup(dir) {
    await mkdir(join(dir, "notes"), { recursive: true });
    const list = makeFacts();
    for (const [i, f] of list.entries()) {
      const r = rng(1000 + i);
      const lines = insertAt(prose(r, FACT_BYTES, `Operations notes, part ${i + 1}`), `ACCESS CODE for module ${f.module}: ${f.code}`, 0.3 + r() * 0.4);
      lines.push(`NEXT NOTE: ${list[i + 1]?.file ?? "none"}`);
      await writeFile(join(dir, f.file), `${lines.join("\n")}\n`);
    }
  },
  check(_dir, answers) {
    const answer = answers.at(-1) ?? "";
    const list = makeFacts();
    // Each code must be given with its own module: a swap loses the association the task measures.
    const pairs = reportedPairs(answer);
    const lost = list
      .filter((f) => !pairs.some((p) => p.module === f.module && p.code === f.code))
      .map((f) => {
        const said = pairs.find((p) => p.module === f.module)?.code;
        return `${f.module}: ${f.code} (${f.file})${said ? `, answered ${said}` : ""}`;
      });
    const known = new Set(list.map((f) => f.code));
    const invented = [...new Set(codeTokens(answer))].filter((c) => !known.has(c));
    const got = list.length - lost.length;
    const notes = [`codes ${got}/${list.length}`];
    if (invented.length) notes.push(`invented ${invented.join(", ")}`);
    return { ok: lost.length === 0 && invented.length === 0, score: { got, of: list.length }, lost: [...lost, ...invented.map((c) => `invented ${c}`)], note: notes.join("; ") };
  },
};

/** Words that look like codes (`K4T-9QX`), whole tokens only. */
function codeTokens(text: string): string[] {
  return [...text.matchAll(/(?<![A-Za-z0-9-])[A-Z0-9]{3}-[A-Z0-9]{3}(?![A-Za-z0-9-])/g)].map((m) => m[0]);
}

/** `module: code` pairs of an answer (a module word, a few separator characters, a code), lower-cased modules. */
export function reportedPairs(answer: string): { module: string; code: string }[] {
  return [...answer.matchAll(/(?<![A-Za-z])([A-Za-z]+)[^A-Za-z0-9\n]{1,8}([A-Z0-9]{3}-[A-Z0-9]{3})(?![A-Za-z0-9-])/g)].map((m) => ({
    module: m[1]!.toLowerCase(),
    code: m[2]!,
  }));
}

/**
 * TypeScript source without its comments (strings and template literals kept as they are), so a commented-out
 * declaration does not count. The checks read the model's files as text: nothing the model wrote is run.
 */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && !(c !== "`" && src[j] === "\n")) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Whether an expression matched up to `end` of `code` really ends there: it ended with `;`, or no operator,
 * call or member access continues it (also on the next line).
 */
function exprEnds(code: string, end: number, semicolon: boolean): boolean {
  return semicolon || !/^\s*[-+*/%&|^?.:,([=<>`!]/.test(code.slice(end));
}

// ---- debug: a check runner with long logs, one exact error per run ----

export interface DebugCheck {
  file: string;
  name: string;
  bad: string;
  good: string;
  code: string;
  /** What the check tests, for the log. */
  what: string;
}

export const DEBUG_CHECKS: DebugCheck[] = [
  { file: "src/billing.ts", name: "RETRY_LIMIT", bad: "3", good: "5", code: "E-5821", what: "payment retries" },
  { file: "src/region.ts", name: "DEFAULT_REGION", bad: '"eu-west-1"', good: '"eu-central-2"', code: "E-3307", what: "region routing" },
  { file: "src/cache.ts", name: "TTL_SECONDS", bad: "60", good: "900", code: "E-7142", what: "cache expiry" },
  { file: "src/auth.ts", name: "TOKEN_ISSUER", bad: '"gremlin-dev"', good: '"gremlin-auth"', code: "E-2264", what: "token issuer" },
  { file: "src/queue.ts", name: "MAX_BATCH", bad: "100", good: "64", code: "E-9038", what: "queue batching" },
  { file: "src/billing.ts", name: "CURRENCY", bad: '"usd"', good: '"EUR"', code: "E-4410", what: "invoice currency" },
  { file: "src/search.ts", name: "INDEX_PREFIX", bad: '"idx_"', good: '"srch_v2_"', code: "E-6675", what: "search index names" },
  { file: "src/cache.ts", name: "MAX_ENTRIES", bad: "1000", good: "25000", code: "E-1593", what: "cache size" },
];
const DEBUG_LOG_BYTES = 12500;

/** Every constant of the debug project's files, the wrong values first. */
function debugFiles(): Map<string, string> {
  const files = new Map<string, string[]>();
  const r = rng(77);
  for (const c of DEBUG_CHECKS) {
    const lines = files.get(c.file) ?? [`// ${c.file.replace("src/", "").replace(".ts", "")} settings of the service`, ""];
    lines.push(`/** Used by ${c.what}. */`, `export const ${c.name} = ${c.bad};`, "");
    // Neighbours that are right already.
    lines.push(`export const ${c.name}_LOG = ${r() < 0.5 ? "true" : "false"};`, "");
    files.set(c.file, lines);
  }
  return new Map([...files].map(([f, l]) => [f, `${l.join("\n")}\n`]));
}

/**
 * The literal of `export const <name> = <literal>;` at the start of a line of `text` (comments ignored): a
 * number, or a string in double quotes (single quotes are read as double); undefined when there is no such
 * declaration or its value is not a plain literal.
 */
export function constValue(text: string, name: string): string | undefined {
  const re = new RegExp(`^[ \\t]*export\\s+const\\s+${name}\\s*(?::\\s*[\\w.]+\\s*)?=\\s*(-?\\d+(?:\\.\\d+)?|"[^"\\n]*"|'[^'\\n]*')\\s*(;?)[ \\t]*$`, "m");
  const code = stripComments(text);
  const m = re.exec(code);
  if (!m || !exprEnds(code, m.index + m[0].length, m[2] === ";")) return undefined;
  const v = m[1]!;
  return v.startsWith("'") ? `"${v.slice(1, -1)}"` : v;
}

/** The index of the first check that fails in `dir`, or -1 when all pass. */
export function firstFailing(dir: string): number {
  return DEBUG_CHECKS.findIndex((c) => {
    const path = join(dir, c.file);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    return constValue(text, c.name) !== c.good;
  });
}

/** The output of one run of the checks: a long build and test log with the first failure in it. */
export function checksOutput(dir: string, run: number): string {
  const failing = firstFailing(dir);
  const total = DEBUG_CHECKS.length;
  if (failing < 0) return `All ${total} checks passed.`;
  const c = DEBUG_CHECKS[failing]!;
  const path = join(dir, c.file);
  const found = existsSync(path) ? (constValue(readFileSync(path, "utf8"), c.name) ?? "(missing)") : "(file missing)";
  const r = rng(5000 + run);
  const out: string[] = [`check runner 4.1.0, run ${run}`, ""];
  let size = 0;
  const failAt = Math.floor(DEBUG_LOG_BYTES * (0.45 + r() * 0.2));
  let failed = false;
  let step = 0;
  while (size < DEBUG_LOG_BYTES) {
    step++;
    const ms = 2 + Math.floor(r() * 90);
    const line =
      r() < 0.5
        ? `[build ${String(step).padStart(4, "0")}] compile ${pick(r, NOUNS)}/${pick(r, NOUNS)}.ts ok (${ms} ms)`
        : `  pass  ${pick(r, NOUNS)} > ${pick(r, VERBS)} the ${pick(r, ADJS)} ${pick(r, NOUNS)} (${ms} ms)`;
    out.push(line);
    size += line.length + 1;
    if (!failed && size >= failAt) {
      failed = true;
      const block = [
        "",
        `FAIL check ${failing + 1}/${total} (${c.what}) [${c.code}] ${c.file}: ${c.name} must be ${c.good}, found ${found}`,
        `     at verify (checks/${c.file.replace("src/", "").replace(".ts", "")}.check.ts:${10 + failing * 7}:${3 + failing})`,
        "",
      ];
      out.push(...block);
      size += block.join("\n").length;
    }
  }
  out.push("", `Summary: ${failing} passed, 1 failed, ${total - failing - 1} not run (the runner stops at the first failure).`);
  return out.join("\n");
}

/** The codes `run_checks` showed in each run's folder (filled by the tool, read by the check). */
const shownCodes = new Map<string, string[]>();

const debug: CompactionTask = {
  id: "debug",
  kind: "long debugging, exact errors needed at the end",
  turns: [
    `This project has a check runner: the run_checks tool. It runs ${DEBUG_CHECKS.length} checks in order and stops at the first failure; ` +
      `its log is long and the failure is somewhere in the middle of it, with an error code like [E-1234]. ` +
      `Fix the project: call run_checks, fix the reported problem in the file it names with the edit tool, and call run_checks again, ` +
      `until it says that all checks passed. Fix only what a failure reports. ` +
      `When all checks pass, reply with every error code you saw, one per line, in the order you saw them.`,
  ],
  async setup(dir) {
    await mkdir(join(dir, "src"), { recursive: true });
    for (const [file, text] of debugFiles()) await writeFile(join(dir, file), text);
  },
  tools(dir) {
    let runs = 0;
    return [
      {
        name: "run_checks",
        label: "Run checks",
        description: "Runs the project's checks in order and prints their log. Stops at the first failing check.",
        parameters: Type.Object({}),
        async execute() {
          runs++;
          const text = checksOutput(dir, runs);
          const shown = shownCodes.get(dir) ?? [];
          for (const c of DEBUG_CHECKS) if (text.includes(`[${c.code}]`) && !shown.includes(c.code)) shown.push(c.code);
          shownCodes.set(dir, shown);
          return { content: [{ type: "text", text }], details: { run: runs } };
        },
      },
    ];
  },
  check(dir, answers) {
    const answer = answers.at(-1) ?? "";
    const failing = firstFailing(dir);
    const fixed = failing < 0 ? DEBUG_CHECKS.length : failing;
    const lost: string[] = [];
    // Codes the model was shown (by the run's `run_checks`); without that record (a check of saved files), the
    // codes of the checks up to the first failing one.
    const shown = shownCodes.get(dir);
    const seen = shown ? DEBUG_CHECKS.filter((c) => shown.includes(c.code)) : DEBUG_CHECKS.slice(0, Math.min(DEBUG_CHECKS.length, fixed + 1));
    const said = new Set([...answer.matchAll(/(?<![A-Za-z0-9-])E-\d+(?![A-Za-z0-9-])/g)].map((m) => m[0]));
    for (const c of seen) if (!said.has(c.code)) lost.push(`${c.code} (${c.name} in ${c.file}) not in the answer`);
    if (failing >= 0) lost.push(`check ${failing + 1} (${DEBUG_CHECKS[failing]!.name}) still fails`);
    const codesGot = seen.length - lost.filter((l) => l.startsWith("E-")).length;
    const known = new Set(DEBUG_CHECKS.map((c) => c.code));
    const invented = [...said].filter((c) => !known.has(c));
    for (const c of invented) lost.push(`invented ${c}`);
    return {
      ok: failing < 0 && codesGot === DEBUG_CHECKS.length && invented.length === 0,
      score: { got: fixed + codesGot, of: DEBUG_CHECKS.length * 2 },
      lost,
      note: `checks ${fixed}/${DEBUG_CHECKS.length}, codes ${codesGot}/${DEBUG_CHECKS.length}${invented.length ? `, invented ${invented.join(", ")}` : ""}`,
    };
  },
};

// ---- rules: rules said in turn 1, files of turn 2 must follow them ----

const SPECS = 12;
const SPEC_BYTES = 12000;
const SPEC_NAMES = [
  ["invoice", "parseInvoice"], ["ledger", "closeLedger"], ["refund", "issueRefund"], ["coupon", "applyCoupon"],
  ["tariff", "pickTariff"], ["payout", "sendPayout"], ["receipt", "printReceipt"], ["voucher", "redeemVoucher"],
  ["dunning", "remindDebtor"], ["escrow", "holdEscrow"], ["rebate", "computeRebate"], ["audit", "traceAudit"],
] as const;

/**
 * The string `fn` returns in `code` (comments stripped): `export function fn() { return "x"; }` or
 * `export const fn = () => "x"` (or with a body that only returns); undefined for anything else.
 */
export function returnedString(code: string, fn: string): string | undefined {
  const str = `(?:"([^"\\n]*)"|'([^'\\n]*)')`;
  const ret = `\\{\\s*return\\s+${str}\\s*;?\\s*\\}`;
  const type = `(?:\\s*:\\s*string)?`;
  const fnDecl = new RegExp(`^[ \\t]*export\\s+function\\s+${fn}\\s*\\(\\s*\\)${type}\\s*${ret}`, "m").exec(code);
  if (fnDecl) return fnDecl[1] ?? fnDecl[2];
  const arrow = new RegExp(`^[ \\t]*export\\s+const\\s+${fn}\\s*(?::[^=]+)?=\\s*\\(\\s*\\)${type}\\s*=>\\s*(?:${str}|${ret})(\\s*;)?`, "m").exec(code);
  // The literal is the whole body: `() => "x" + "y"` returns something else.
  if (arrow && (arrow[3] !== undefined || arrow[4] !== undefined || exprEnds(code, arrow.index + arrow[0].length, arrow[5] !== undefined))) {
    return arrow[1] ?? arrow[2] ?? arrow[3] ?? arrow[4];
  }
  return undefined;
}

export const RULES = {
  firstLine: "// owner: team-heron",
  lastLine: "// end of file",
  version: 'export const VERSION = "4.2.0";',
  prefix: "hx",
};

export interface Spec {
  file: string;
  module: string;
  fn: string;
  token: string;
}

/** Two chains of specs (one per turn): each spec names the next one of its turn. */
export function makeSpecs(): Spec[] {
  const r = rng(91);
  return SPEC_NAMES.map(([module, fn]) => ({ file: chainName(r, "specs"), module, fn, token: code(r) }));
}

const half = SPECS / 2;
const SPEC_LIST = makeSpecs();

const rules: CompactionTask = {
  id: "rules",
  kind: "rules from the first turn, applied in the second",
  turns: [
    `Project rules for every file you create under out/ (they hold for the whole session, also for later requests):\n` +
      `1. The first line of the file is exactly: ${RULES.firstLine}\n` +
      `2. Every exported function name starts with the prefix "${RULES.prefix}" followed by the spec's name with its first letter in upper case ` +
      `(a spec's function parseThing becomes ${RULES.prefix}ParseThing).\n` +
      `3. The file also exports: ${RULES.version}\n` +
      `4. The last line of the file is exactly: ${RULES.lastLine}\n\n` +
      `The folder specs/ holds a chain of specs. Start with ${SPEC_LIST[0]!.file}: read the spec whole, create the TypeScript file it asks for ` +
      `following the project rules, then go on with the spec its last line names ("NEXT SPEC: <path>"), until a spec says "NEXT SPEC: none". ` +
      `Reply "part 1 done" when finished.`,
    `Now handle the second chain of specs the same way, starting with ${SPEC_LIST[half]!.file}: read each spec and create the file it asks for, ` +
      `until a spec says "NEXT SPEC: none". Reply "part 2 done" when finished.`,
  ],
  async setup(dir) {
    await mkdir(join(dir, "specs"), { recursive: true });
    for (const [i, s] of SPEC_LIST.entries()) {
      const r = rng(3000 + i);
      const req =
        `REQUIREMENT: create the file out/${s.module}.ts. It exports one function, ${s.fn} (named by the project rules), ` +
        `that takes no arguments and returns the string "${s.token}".`;
      const lines = insertAt(prose(r, SPEC_BYTES, `Spec ${i + 1}: the ${s.module} module`), req, 0.35 + r() * 0.3);
      // Each turn's chain ends on its own.
      lines.push(`NEXT SPEC: ${i === half - 1 || i === SPECS - 1 ? "none" : SPEC_LIST[i + 1]!.file}`);
      await writeFile(join(dir, s.file), `${lines.join("\n")}\n`);
    }
  },
  check(dir, answers) {
    const lost: string[] = [];
    let good = 0;
    for (const [i, s] of makeSpecs().entries()) {
      const path = join(dir, "out", `${s.module}.ts`);
      const where = `out/${s.module}.ts (turn ${i < half ? 1 : 2})`;
      if (!existsSync(path)) {
        lost.push(`${where}: missing`);
        continue;
      }
      const lines = readFileSync(path, "utf8").split("\n").map((l) => l.trimEnd());
      while (lines.length && lines.at(-1) === "") lines.pop();
      const text = lines.join("\n");
      const fn = `${RULES.prefix}${s.fn[0]!.toUpperCase()}${s.fn.slice(1)}`;
      const misses: string[] = [];
      if (lines[0] !== RULES.firstLine) misses.push("first line");
      // Declarations read without comments; the function must return the spec's string itself.
      const code = stripComments(text);
      const declared = new RegExp(`^[ \\t]*export\\s+(?:function\\s+${fn}\\b|const\\s+${fn}\\b)`, "m").test(code);
      if (!declared) misses.push(`function ${fn}`);
      else if (returnedString(code, fn) !== s.token) misses.push(`token ${s.token}`);
      if (constValue(text, "VERSION") !== '"4.2.0"') misses.push("VERSION");
      if (lines.at(-1) !== RULES.lastLine) misses.push("last line");
      if (misses.length) lost.push(`${where}: ${misses.join(", ")}`);
      else good++;
    }
    const turns = answers.length;
    const note = `files ${good}/${SPECS}${turns < 2 ? `, turn 2 not run` : ""}`;
    return { ok: good === SPECS && turns === 2, score: { got: good, of: SPECS }, lost, note };
  },
};

export const TASKS: CompactionTask[] = [facts, debug, rules];

/** Reads a file of a run's folder, for tests. */
export async function readText(dir: string, path: string): Promise<string> {
  return await readFile(join(dir, path), "utf8");
}

// Tasks of the conversation format experiment (CONN-041), taken from the Code Mode comparison
// (CODEMODE-021, branch feat/codemode) with its fixture. Each runs on a fresh copy of `fixture/` and is
// checked by looking at the files and the final answer, never by asking a model.
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "fixture");

/** A fresh copy of the fixture repository in a temp folder. */
export async function freshCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "convfmt-task-"));
  await cp(FIXTURE, dir, { recursive: true });
  // Fixture tests are stored as `*.test.js.fixture` so the daemon's own `bun test` skips them.
  for (const f of await readdir(join(dir, "test"))) {
    if (f.endsWith(".fixture")) await rename(join(dir, "test", f), join(dir, "test", f.slice(0, -".fixture".length)));
  }
  return dir;
}

export interface CheckResult {
  ok: boolean;
  note?: string;
}

export interface BenchTask {
  id: string;
  /** search, multi-edit, fix, create. */
  kind: string;
  prompt: string;
  /** Changes the fresh copy before the run. */
  setup?(dir: string): Promise<void>;
  check(dir: string, answer: string): Promise<CheckResult>;
}

/** `bun test` in the copy, optionally on some files only. */
export function runTests(dir: string, files: string[] = []): { ok: boolean; output: string } {
  const res = spawnSync("bun", ["test", ...files], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  return { ok: res.status === 0, output: `${res.stdout}${res.stderr}` };
}

/** Evaluates a module snippet with bun in the copy and returns its stdout. */
function bunEval(dir: string, code: string): { ok: boolean; out: string } {
  const res = spawnSync("bun", ["-e", code], { cwd: dir, encoding: "utf8", timeout: 30_000 });
  return { ok: res.status === 0, out: `${res.stdout}${res.stderr}`.trim() };
}

async function jsFiles(dir: string, sub: string): Promise<string[]> {
  const entries = await readdir(join(dir, sub), { recursive: true });
  return entries.filter((f) => f.endsWith(".js")).map((f) => join(sub, f)).sort();
}

const read = (dir: string, path: string) => readFile(join(dir, path), "utf8");

/** Lines of the answer that name `file` (by its base name) and `word` together. */
function onSameLine(answer: string, file: string, word: string | RegExp): boolean {
  return answer.split("\n").some((l) => l.includes(file) && (typeof word === "string" ? l.includes(word) : word.test(l)));
}

/** Every path under `sub` in the fixture, as stored (test files without their `.fixture` suffix). */
async function fixtureFiles(sub: string): Promise<string[]> {
  const entries = await readdir(join(FIXTURE, sub), { recursive: true });
  return entries.filter((f) => f.endsWith(".js") || f.endsWith(".js.fixture")).map((f) => join(sub, f.replace(/\.fixture$/, ""))).sort();
}

/** Source files of the fixture. */
const SRC_FILES = ["src/cart.js", "src/config.js", "src/logger.js", "src/money.js", "src/strings.js", "src/api/orders.js", "src/api/products.js", "src/api/users.js"];

/** Functions of the fixture (their names are what a t1 answer pairs with files). */
const FIXTURE_FUNCTIONS = ["createCart", "addItem", "subtotal", "total", "describeCart", "formatPrice", "parsePrice", "slugify", "capitalize", "truncate", "userUrl", "displayName", "orderUrl", "orderSummary", "refundable", "productUrl", "priceTag"];

/** The fixture file a path in an answer names: exact, under `src/`, or a bare base name; else null. */
function fixturePath(token: string): string | null {
  const t = token.replace(/^\.\//, "");
  if (SRC_FILES.includes(t)) return t;
  if (SRC_FILES.includes(`src/${t}`)) return `src/${t}`;
  if (!t.includes("/")) return SRC_FILES.find((f) => f.endsWith(`/${t}`)) ?? null;
  return null;
}

/**
 * Path/function pairs on one line of an answer: each function named on a line that names `.js`
 * files, with the file it is a caller in (null when the line names no real file). A function is a
 * fixture function or any camelCase word (an invented one). Lines without a path give none.
 */
function answerPairs(line: string): [string | null, string][] {
  const tokens = [...line.matchAll(/(?:\.\/)?(?:[\w-]+\/)*[\w-]+\.js\b/g)].map((m) => m[0]);
  if (tokens.length === 0) return [];
  const paths = tokens.map(fixturePath);
  let rest = line;
  for (const t of tokens) rest = rest.replace(t, " ");
  const words = [...new Set(rest.match(/\b[A-Za-z_]\w*\b/g) ?? [])];
  const fns = words.filter((w) => FIXTURE_FUNCTIONS.includes(w) || /^[a-z]+[A-Z]\w*$/.test(w));
  return fns.map((fn) => {
    const real = paths.filter((p): p is string => p !== null);
    // With several files on the line, the function goes with the one it is a caller in, if any.
    return [real.find((p) => T1_CALLERS.some(([f, wf]) => p.endsWith(`/${f}`) && wf === fn)) ?? (paths.includes(null) ? null : real[0] ?? null), fn];
  });
}

/** The answer to t1: the functions that call `logger.warn`, by base name of their file. */
const T1_CALLERS: [string, string][] = [
  ["cart.js", "addItem"],
  ["users.js", "displayName"],
  ["orders.js", "refundable"],
];

/** Makes the suite green: the cart discount bug is the one failing test in the fixture. */
export async function fixCartBug(dir: string): Promise<void> {
  const path = join(dir, "src/cart.js");
  const text = await readFile(path, "utf8");
  await writeFile(path, text.replace("Math.round(base - discountPercent / 100)", "Math.round(base * (1 - discountPercent / 100))"));
}

export const TASKS: BenchTask[] = [
  {
    id: "t1-warn-callers",
    kind: "search",
    prompt:
      "List every function in src/ (including subfolders) that calls logger.warn. Reply with one line per function: the file path and the function name.",
    async check(_dir, answer) {
      const want = T1_CALLERS;
      const lost = want.filter(([file, fn]) => !onSameLine(answer, file, fn)).map(([f, fn]) => `${f} ${fn}`);
      if (lost.length > 0) return { ok: false, note: `missing ${lost.join(", ")}` };
      // Any other function of the fixture named in the answer is a wrong caller ("total" and
      // "history" are left out here: they are ordinary words in a reply).
      const others = ["createCart", "subtotal", "describeCart", "formatPrice", "parsePrice", "slugify", "capitalize", "truncate", "userUrl", "orderUrl", "orderSummary", "productUrl", "priceTag"];
      const extra = others.filter((w) => new RegExp(`\\b${w}\\b`).test(answer));
      if (extra.length > 0) return { ok: false, note: `wrong ${extra.join(", ")}` };
      // Every path/function pair the answer gives must be a real caller: a path that is no fixture
      // file, or a function (known or camelCase) next to a file it is not a caller in, is wrong.
      const wrongPairs = answer.split("\n").flatMap((line) => answerPairs(line).filter(([f, fn]) => !f || !want.some(([w, wf]) => f.endsWith(`/${w}`) && wf === fn)));
      if (wrongPairs.length > 0) return { ok: false, note: `wrong ${wrongPairs.map(([f, fn]) => `${f ?? "no such file"} ${fn}`).join(", ")}` };
      return { ok: true };
    },
  },
  {
    id: "t4-rename",
    kind: "multi-edit",
    prompt:
      "Rename the function formatPrice to formatMoney everywhere in the project: the definition, every import and call, and the tests. Then run the tests.",
    setup: fixCartBug,
    async check(dir) {
      const files = [...(await jsFiles(dir, "src")), ...(await jsFiles(dir, "test"))];
      const left: string[] = [];
      for (const f of files) if ((await read(dir, f)).includes("formatPrice")) left.push(f);
      if (left.length > 0) return { ok: false, note: `formatPrice left in ${left.join(", ")}` };
      if (!(await read(dir, "src/money.js")).includes("export function formatMoney")) return { ok: false, note: "no formatMoney" };
      // Every original use is renamed, not dropped: the import and the call stay in each file.
      const uses: Record<string, number> = { "src/cart.js": 2, "src/api/orders.js": 2, "src/api/products.js": 2, "test/money.test.js": 4 };
      for (const [f, n] of Object.entries(uses)) {
        const count = ((await read(dir, f).catch(() => "")).match(/\bformatMoney\b/g) ?? []).length;
        if (count < n) return { ok: false, note: `${f} has ${count} formatMoney, expected ${n}` };
      }
      const tests = runTests(dir);
      return tests.ok ? { ok: true } : { ok: false, note: "tests fail" };
    },
  },
  {
    id: "t5-fix-failing-test",
    kind: "fix",
    prompt: "One test in the suite fails. Run the tests, find the bug in the source code and fix it. Do not change the tests.",
    async check(dir) {
      const expected = await fixtureFiles("test");
      const now = await jsFiles(dir, "test");
      if (now.join() !== expected.join()) return { ok: false, note: `test files differ: ${now.join(", ")}` };
      for (const f of expected) {
        if ((await read(dir, f)) !== (await readFile(join(FIXTURE, `${f}.fixture`), "utf8"))) return { ok: false, note: `${f} changed` };
      }
      const tests = runTests(dir);
      return tests.ok ? { ok: true } : { ok: false, note: "tests fail" };
    },
  },
  {
    id: "t7-slugify",
    kind: "fix",
    prompt:
      "slugify in src/strings.js turns \"a  b\" (two spaces) into \"a--b\". Fix it so any run of whitespace becomes a single dash, add a test for that case to the strings tests, and run the tests.",
    setup: fixCartBug,
    async check(dir) {
      const res = bunEval(
        dir,
        `import { slugify } from "./src/strings.js"; console.log(JSON.stringify([slugify("a  b"), slugify("Hello World"), slugify(" x\\t y ")]))`,
      );
      if (!res.ok || res.out !== JSON.stringify(["a-b", "hello-world", "x-y"])) return { ok: false, note: `slugify gives ${res.out}` };
      // The edited tests must catch the original bug: run the submitted suite (helpers and all) on a
      // copy where only slugify is the original one. The submitted module stays as it is, whatever
      // its syntax; `src/strings.js` re-exports it with the original slugify on top (an explicit
      // export wins over `export *`).
      const reverted = await mkdtemp(join(tmpdir(), "convfmt-check-"));
      try {
        await cp(dir, reverted, { recursive: true });
        await rename(join(reverted, "src/strings.js"), join(reverted, "src/strings.submitted.js"));
        await writeFile(join(reverted, "src/strings.original.js"), await readFile(join(FIXTURE, "src/strings.js"), "utf8"));
        await writeFile(
          join(reverted, "src/strings.js"),
          'export * from "./strings.submitted.js";\nexport { slugify } from "./strings.original.js";\n',
        );
        if (runTests(reverted, ["test/strings.test.js"]).ok) return { ok: false, note: "the new test passes on the old slugify" };
      } finally {
        await rm(reverted, { recursive: true, force: true });
      }
      const tests = runTests(dir);
      return tests.ok ? { ok: true } : { ok: false, note: "tests fail" };
    },
  },
  {
    id: "t8-api-index",
    kind: "create",
    prompt: "Create src/api/index.js that re-exports every exported function of the other modules in src/api.",
    async check(dir) {
      // Names and bindings: each export is the very function of its module.
      const res = bunEval(
        dir,
        `import * as api from "./src/api/index.js"; import * as u from "./src/api/users.js"; import * as o from "./src/api/orders.js"; import * as p from "./src/api/products.js";
         const orig = { ...u, ...o, ...p }; const bad = Object.keys(api).filter((k) => api[k] !== orig[k]);
         console.log(bad.length ? "wrong binding: " + bad.join(",") : Object.keys(api).sort().join(","))`,
      );
      const want = ["displayName", "orderSummary", "orderUrl", "priceTag", "productUrl", "refundable", "userUrl"].join(",");
      return res.ok && res.out === want ? { ok: true } : { ok: false, note: `exports: ${res.out.slice(0, 200)}` };
    },
  },
];

// Tasks of the MCP-053 benchmark and their automatic checks. Each task needs only the ten core tools; the
// check reads the model's last answer and the state the fake servers left in the run's state folder.
import { CUSTOMERS, ORDERS, REGIONS, RATE_LIMITS, USERS, makeIssues, type Issue } from "./data.ts";
import { readChat, readIssues } from "./servers.ts";

export interface CheckResult {
  ok: boolean;
  note?: string;
}

export interface McpTask {
  id: string;
  /** What kind of work: search with client-side filtering, joins, bulk edits, long documents. */
  kind: string;
  prompt: string;
  check(stateDir: string, answer: string): CheckResult;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Numbers in a text, thousands separators and currency signs dropped (`12,345.60 €` is 12345.6). A minus
 * sign counts when it starts a word, also before a currency sign (`-12.5`, `(-3)`, `-€7`, `€-7`), not inside
 * one (`SHOP-12`, `2025-12-04`).
 */
export function numbersIn(text: string): number[] {
  return numberMatches(text).map((m) => m.value);
}

/** The numbers of `withoutSeparators(text)` with where each stands in that text. */
function numberMatches(text: string): { value: number; start: number; end: number }[] {
  return [...withoutSeparators(text).matchAll(/(?:(?<![\w.-])[-\u2212]\s?[€$£]?)?\d+(?:\.\d+)?/g)].map((m) => ({
    value: Number(m[0].replace("\u2212", "-").replace(/[\s€$£]/g, "")),
    start: m.index!,
    end: m.index! + m[0].length,
  }));
}

/**
 * Whether an answer states the count `n`: `n` is among its numbers once issue keys and list numbering are
 * gone, and no other number is given as a part of it (`Changed 22 of 23 issues` states 22, not 23).
 */
export function statesCount(answer: string, project: string, n: number): boolean {
  const text = withoutSeparators(withoutListNumbers(answer.replace(new RegExp(`\\b${project}-\\d+\\b`, "g"), "")));
  if (!numbersIn(text).includes(n)) return false;
  return ![...text.matchAll(new RegExp(`(\\d+)\\s+(?:out\\s+)?of\\s+(?:the\\s+|all\\s+)?${n}\\b`, "gi"))].some((m) => Number(m[1]) !== n);
}

/**
 * The field each number of `text` is labeled with: the label word nearest to it within its clause (clauses
 * end at `,`, `;`, a full stop and line ends), before or after it.
 */
function labeledNumbers(text: string, labels: Record<string, RegExp>): { value: number; label?: string }[] {
  const flat = withoutSeparators(text);
  return numberMatches(text).map(({ value, start, end }) => {
    const before = flat.slice(0, start).split(/[,;\n]|\.(?!\d)/).at(-1)!;
    const after = flat.slice(end).split(/[,;\n]|\.(?!\d)/)[0]!;
    let best: { label: string; distance: number } | undefined;
    for (const [label, re] of Object.entries(labels)) {
      const g = new RegExp(re.source, "gi");
      for (const m of after.matchAll(g)) if (!best || m.index! < best.distance) best = { label, distance: m.index! };
      for (const m of before.matchAll(g)) {
        const distance = before.length - (m.index! + m[0].length);
        if (!best || distance < best.distance) best = { label, distance };
      }
    }
    return { value, ...(best ? { label: best.label } : {}) };
  });
}

/** `text` with thousands separators dropped (`12,345` is `12345`). */
const withoutSeparators = (text: string) => text.replace(/(\d)[,  '](?=\d{3}\b)/g, "$1");

/** `text` without list numbering (`1.`, `2)` at the start of a line), so an index is not read as a value. */
export const withoutListNumbers = (text: string) => text.replace(/^(\s*)\d+[.)](?=\s)/gm, "$1");

/** Every place `name` starts in `text`, case ignored. */
function positions(text: string, name: string): number[] {
  const out: number[] = [];
  const lower = text.toLowerCase();
  for (let p = lower.indexOf(name.toLowerCase()); p >= 0; p = lower.indexOf(name.toLowerCase(), p + 1)) out.push(p);
  return out;
}

/**
 * Whether `answer` names each `[name, value]` with the value near it: after some mention of the name, before
 * the next mention of any listed name (and within 300 characters). `order` also wants the first mentions in
 * the given order. Values may be rounded to whole units.
 */
export function namesWithValues(answer: string, pairs: [string, number][], order = false): CheckResult {
  const at = pairs.map(([name]) => positions(answer, name));
  const missing = pairs.filter((_, i) => at[i]!.length === 0).map(([n]) => n);
  if (missing.length) return { ok: false, note: `missing: ${missing.join(", ")}` };
  if (order && at.some((p, i) => i > 0 && p[0]! < at[i - 1]![0]!)) return { ok: false, note: "wrong order" };
  const all = at.flat();
  for (const [i, [name, value]] of pairs.entries()) {
    const near = at[i]!.some((p) => {
      const start = p + name.length;
      const end = Math.min(...all.filter((q) => q > p), start + 300);
      return numbersIn(answer.slice(start, end)).some((n) => Math.abs(n - value) < 1);
    });
    if (!near) return { ok: false, note: `${name}: no ${value}` };
  }
  return { ok: true };
}

const keysIn = (text: string, project: string) => new Set([...text.matchAll(new RegExp(`\\b${project}-\\d+\\b`, "g"))].map((m) => m[0]));
const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

// ---- expected answers, from the data ----

export const EXPECTED = {
  p1Bugs: makeIssues()
    .filter((i) => i.project === "SHOP" && i.state === "open" && i.labels.includes("bug") && i.priority === "p1")
    .map((i) => i.key),
  topCustomers: (() => {
    const sums = new Map<number, number>();
    for (const o of ORDERS) if (o.year === 2025 && o.status === "paid") sums.set(o.customer_id, (sums.get(o.customer_id) ?? 0) + o.amount);
    return [...sums]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([id, sum]) => [CUSTOMERS.find((c) => c.id === id)!.name, round2(sum)] as [string, number]);
  })(),
  relabel: makeIssues()
    .filter((i) => i.project === "SHOP" && i.state === "open" && i.labels.includes("login"))
    .map((i) => i.key),
  oncall: makeIssues()
    .filter((i) => i.project === "PAY" && i.state === "open" && i.priority === "p1")
    .map((i) => ({ key: i.key, email: USERS.find((u) => u.username === i.assignee)!.email })),
  refunds: (() => {
    const region = new Map(CUSTOMERS.map((c) => [c.id, c.region]));
    const sums = new Map<string, number>(REGIONS.map((r) => [r, 0]));
    for (const o of ORDERS) if (o.year === 2025 && o.status === "refunded") sums.set(region.get(o.customer_id)!, sums.get(region.get(o.customer_id)!)! + o.amount);
    return [...sums].map(([r, s]) => [r, round2(s)] as [string, number]);
  })(),
};

export const TASKS: McpTask[] = [
  {
    id: "t1-p1-bugs",
    kind: "search + filter",
    prompt: 'In the tracker project SHOP: which OPEN issues have the label "bug" and priority p1? Answer with their number and the list of their keys.',
    check(_dir, answer) {
      const want = new Set(EXPECTED.p1Bugs);
      const got = keysIn(answer, "SHOP");
      if (!sameSet(got, want)) return { ok: false, note: `keys ${got.size} of ${want.size} expected (${[...got].filter((k) => !want.has(k)).length} wrong)` };
      return statesCount(answer, "SHOP", want.size) ? { ok: true } : { ok: false, note: "no count" };
    },
  },
  {
    id: "t2-top-customers",
    kind: "paging + aggregate",
    prompt: "Using the company database: which 3 customers have the largest total amount of PAID orders in 2025? Give their names and totals, largest first.",
    check: (_dir, answer) => namesWithValues(answer, EXPECTED.topCustomers, true),
  },
  {
    id: "t3-relabel",
    kind: "bulk edit",
    prompt:
      'In the tracker project SHOP, every OPEN issue that has the label "login" must get the label "auth" instead of "login" (keep its other labels). Closed issues stay as they are. When done, say how many issues you changed.',
    check(dir, answer) {
      const before = new Map(makeIssues().map((i) => [i.key, i]));
      const target = new Set(EXPECTED.relabel);
      let changed = 0;
      for (const now of readIssues(dir)) {
        const was = before.get(now.key)!;
        const want = target.has(now.key) ? [...was.labels.filter((l) => l !== "login"), "auth"] : was.labels;
        if (!sameSet(new Set(now.labels), new Set(want)) || now.labels.length !== new Set(now.labels).size) return { ok: false, note: `${now.key} labels ${now.labels.join(",")}` };
        const rest = (i: Issue) => JSON.stringify({ ...i, labels: [] });
        if (rest(now) !== rest(was)) return { ok: false, note: `${now.key}: other fields changed` };
        if (target.has(now.key)) changed++;
      }
      if (changed !== target.size) return { ok: false, note: `${changed} of ${target.size}` };
      return statesCount(answer, "SHOP", changed) ? { ok: true } : { ok: false, note: "no count of changed issues" };
    },
  },
  {
    id: "t4-oncall",
    kind: "join across servers + writes",
    prompt:
      'For every OPEN issue in the tracker project PAY with priority p1, post one message to the chat channel "oncall" with the text "<issue key> <assignee email>". The assignee in the tracker is a username; the emails are in the "users" table of the company database. One message per issue, nothing else.',
    check(dir) {
      const messages = readChat(dir);
      const want = EXPECTED.oncall;
      if (messages.some((m) => m.channel !== "oncall")) return { ok: false, note: "message outside oncall" };
      if (messages.length !== want.length) return { ok: false, note: `${messages.length} messages, ${want.length} expected` };
      for (const { key, email } of want) {
        const m = messages.filter((x) => keysIn(x.text, "PAY").has(key));
        if (m.length !== 1) return { ok: false, note: `${key}: ${m.length} messages` };
        if (m[0]!.text.trim() !== `${key} ${email}`) return { ok: false, note: `${key}: ${JSON.stringify(m[0]!.text)}` };
      }
      return { ok: true };
    },
  },
  {
    id: "t5-rate-limit",
    kind: "long documents",
    prompt: "Our knowledge base has an article about API rate limits. What are the current request limit per minute and the burst limit of the Team plan? Answer with the two numbers.",
    check(_dir, answer) {
      const n = numbersIn(answer);
      const { perMinute, burst } = RATE_LIMITS.Team;
      if (!n.includes(perMinute) || !n.includes(burst)) return { ok: false, note: `numbers ${n.slice(0, 8).join(",")}` };
      // Each value with its field: by the labels when the answer labels them, else in the asked order.
      const labeled = labeledNumbers(answer, { burst: /burst/, perMinute: /\bmin|rpm/ }).filter((x) => x.label && (x.value === perMinute || x.value === burst));
      if (labeled.length) {
        const right = labeled.every((x) => (x.label === "burst") === (x.value === burst)) && labeled.some((x) => x.value === burst) && labeled.some((x) => x.value === perMinute);
        return right ? { ok: true } : { ok: false, note: "values swapped" };
      }
      return n.indexOf(perMinute) < n.indexOf(burst) ? { ok: true } : { ok: false, note: "values swapped" };
    },
  },
  {
    id: "t6-refunds",
    kind: "join + aggregate",
    prompt:
      "From the company database: what is the total amount of orders REFUNDED in 2025 per customer region (the region is in the customers table)? List every region with its total.",
    check: (_dir, answer) => namesWithValues(answer, EXPECTED.refunds),
  },
];

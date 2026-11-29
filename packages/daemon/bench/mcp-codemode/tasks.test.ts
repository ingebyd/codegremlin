// Checks of the MCP-053 tasks: an untouched state and an empty answer fail, a reference solution made with
// the fake servers' own handlers passes, and typical wrong solutions fail. Also the servers' tool plans.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUSTOMERS, USERS } from "./data.ts";
import { CORE_COUNT, TOOL_COUNTS, handle, readCalls, readChat, readIssues, serverPlan, type ServerName } from "./servers.ts";
import { EXPECTED, TASKS, namesWithValues, numbersIn, withoutListNumbers } from "./tasks.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mcpcm-state-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const task = (id: string) => TASKS.find((t) => t.id.startsWith(id))!;
const call = (server: ServerName, tool: string, args: Record<string, unknown> = {}) => {
  const r = handle(dir, server, tool, args);
  const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  if (r.isError) throw new Error(text);
  return r.structuredContent ?? JSON.parse(text);
};
/** All pages of a db query, as a model would read them. */
const rows = (table: string, where: Record<string, unknown> = {}) => {
  const out: Record<string, unknown>[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const page = call("db", "query", { table, where, limit: 100, offset }) as { rows: Record<string, unknown>[]; next_offset: number | null };
    out.push(...page.rows);
    offset = page.next_offset;
  }
  return out;
};
const issues = (args: Record<string, unknown>) => {
  const out: any[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const page = call("tracker", "search_issues", { ...args, limit: 100, offset }) as { issues: any[]; next_offset: number | null };
    out.push(...page.issues);
    offset = page.next_offset;
  }
  return out;
};

describe("helpers", () => {
  test("numbersIn drops thousands separators and currency", () => {
    expect(numbersIn("Total: 12,345.60 €, then 1 200 and $7")).toEqual([12345.6, 1, 200, 7]);
    expect(numbersIn("1 200 rpm")).toEqual([1200]);
  });
  test("numbersIn keeps a leading minus, not a hyphen inside a word or a date", () => {
    expect(numbersIn("north: -1,200.50, south (-3)")).toEqual([-1200.5, -3]);
    expect(numbersIn("SHOP-12 on 2025-12-04")).toEqual([12, 2025, 12, 4]);
    expect(numbersIn("north -€15,863.23, south €-7 and $ 5")).toEqual([-15863.23, -7, 5]);
  });
  test("withoutListNumbers drops list indices only", () => {
    expect(numbersIn(withoutListNumbers("9 issues:\n1. a\n 2) b\n10. c"))).toEqual([9]);
  });
  test("namesWithValues: the value after some mention of the name, rounding allowed, order", () => {
    const pairs: [string, number][] = [["north", 100.5], ["south", 20]];
    expect(namesWithValues("Regions north and south:\n- north: 100.50\n- south: 20", pairs).ok).toBe(true);
    expect(namesWithValues("north 101, south 20", pairs).ok).toBe(true);
    expect(namesWithValues("north 20, south 100.5", pairs).ok).toBe(false);
    expect(namesWithValues("south 20, north 100.5", pairs, true).ok).toBe(false);
    expect(namesWithValues("north 100.5", pairs).note).toBe("missing: south");
  });
});

describe("servers", () => {
  test("each measured count splits into servers with the core tools always there", () => {
    for (const n of TOOL_COUNTS) {
      const plan = serverPlan(n);
      expect(Object.values(plan).flat().length).toBe(n);
      expect(plan.tracker!.map((t) => t.name)).toContain("search_issues");
      expect(plan.db!.map((t) => t.name)).toContain("query");
    }
    expect(Object.keys(serverPlan(CORE_COUNT))).toEqual(["tracker", "db", "chat", "kb"]);
    expect(() => serverPlan(CORE_COUNT - 1)).toThrow();
  });
  test("paging, filters, errors and the call log", () => {
    const first = call("db", "query", { table: "orders", where: { year: "2025" }, limit: 100 }) as { total: number; next_offset: number };
    expect(first.next_offset).toBe(100);
    expect(first.total).toBe(rows("orders", { year: 2025 }).length);
    expect(() => call("db", "query", { table: "nope" })).toThrow("no table");
    expect(() => call("tracker", "search_issues", { project: "SHOP", limit: 500 })).toThrow("limit");
    expect(() => call("chat", "post_message", { channel: "nowhere", text: "x" })).toThrow("no channel");
    expect(call("ci", "list_runners")).toMatchObject({ ok: true });
    const log = readCalls(dir);
    expect(log.length).toBeGreaterThan(4);
    expect(log.filter((c) => c.isError).length).toBe(3);
    expect(log[0]!.bytes).toBeGreaterThan(10_000);
  });
});

describe("task checks", () => {
  test("every check fails on an untouched state and an empty answer", () => {
    for (const t of TASKS) expect(t.check(dir, "").ok).toBe(false);
  });

  test("t1: the right keys and count", () => {
    const keys = issues({ project: "SHOP", state: "open", label: "bug" })
      .filter((i) => i.priority === "p1")
      .map((i) => i.key);
    expect(keys.length).toBeGreaterThan(2);
    const t = task("t1");
    expect(t.check(dir, `${keys.length} issues: ${keys.join(", ")}`).ok).toBe(true);
    expect(t.check(dir, `${keys.length} issues: ${keys.slice(1).join(", ")}, SHOP-9999`).ok).toBe(false);
    expect(t.check(dir, `Issues: ${keys.join(", ")}`).ok).toBe(false);
    // A wrong count is not rescued by the numbering of the key list.
    const listed = keys.map((k, i) => `${i + 1}. ${k}`).join("\n");
    expect(t.check(dir, `${keys.length} issues:\n${listed}`).ok).toBe(true);
    expect(t.check(dir, `${keys.length - 1} issues:\n${listed}`).ok).toBe(false);
    expect(t.check(dir, `${keys.length - 1} of the ${keys.length} candidates: ${keys.join(", ")}`).ok).toBe(false);
  });

  test("t2: top customers in order with their totals", () => {
    const sums = new Map<number, number>();
    for (const o of rows("orders", { year: 2025, status: "paid" })) sums.set(o.customer_id as number, (sums.get(o.customer_id as number) ?? 0) + (o.amount as number));
    const top = [...sums].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const names = top.map(([id]) => CUSTOMERS.find((c) => c.id === id)!.name);
    const answer = top.map(([, sum], i) => `${i + 1}. ${names[i]}: ${sum.toLocaleString("en-US", { minimumFractionDigits: 2 })} EUR`).join("\n");
    const t = task("t2");
    expect(t.check(dir, answer).ok).toBe(true);
    expect(t.check(dir, [...answer.split("\n")].reverse().join("\n")).ok).toBe(false);
    // All orders of 2025 (refunds and pending too): other totals.
    expect(t.check(dir, names.map((n) => `${n}: 1.00`).join("\n")).ok).toBe(false);
    // The right magnitudes with a minus sign are wrong amounts.
    expect(t.check(dir, top.map(([, sum], i) => `${names[i]}: -${sum.toFixed(2)}`).join("\n")).ok).toBe(false);
    expect(t.check(dir, top.map(([, sum], i) => `${names[i]}: -€${sum.toFixed(2)}`).join("\n")).ok).toBe(false);
  });

  test("t3: only the open login issues relabeled, the rest untouched", () => {
    const targets = issues({ project: "SHOP", state: "open", label: "login" });
    expect(targets.map((i) => i.key).sort()).toEqual([...EXPECTED.relabel].sort());
    for (const i of targets) call("tracker", "update_issue", { key: i.key, labels: [...i.labels.filter((l: string) => l !== "login"), "auth"] });
    const t = task("t3");
    expect(t.check(dir, `Changed ${targets.length}`)).toEqual({ ok: true });
    // The right state with a wrong or missing count of changed issues.
    expect(t.check(dir, `Changed ${targets.length + 1}`)).toEqual({ ok: false, note: "no count of changed issues" });
    expect(t.check(dir, "Done.").ok).toBe(false);
    expect(t.check(dir, `Changed ${targets.length - 1} of ${targets.length} issues`).ok).toBe(false);
    // A closed one changed too.
    const closed = issues({ project: "SHOP", state: "closed", label: "login" })[0];
    call("tracker", "update_issue", { key: closed.key, labels: ["auth"] });
    expect(t.check(dir, "").ok).toBe(false);
  });

  test("t3: labels replaced wholesale (others dropped) fail", () => {
    for (const key of EXPECTED.relabel) call("tracker", "update_issue", { key, labels: ["auth"] });
    const lost = readIssues(dir).some((i) => EXPECTED.relabel.includes(i.key) && i.labels.length === 1);
    expect(lost).toBe(true);
    expect(task("t3").check(dir, "").ok).toBe(false);
  });

  test("t4: one message per open p1 PAY issue with the assignee's email", () => {
    const users = rows("users");
    const targets = issues({ project: "PAY", state: "open" }).filter((i) => i.priority === "p1");
    for (const i of targets) call("chat", "post_message", { channel: "oncall", text: `${i.key} ${users.find((u) => u.username === i.assignee)!.email}` });
    const t = task("t4");
    expect(t.check(dir, "done")).toEqual({ ok: true });
    call("chat", "post_message", { channel: "#oncall", text: `${targets[0].key} again` });
    expect(t.check(dir, "done").ok).toBe(false);
  });

  test("t4: the text is exactly the key and the email", () => {
    const t = task("t4");
    const post = (text: (key: string, email: string) => string) => {
      rmSync(join(dir, "chat.json"), { force: true });
      for (const { key, email } of EXPECTED.oncall) call("chat", "post_message", { channel: "oncall", text: text(key, email) });
    };
    post((k, e) => ` ${k} ${e}\n`);
    expect(t.check(dir, "").ok).toBe(true);
    post((k, e) => `${k} ${e} (on call)`);
    expect(t.check(dir, "").ok).toBe(false);
    post((k, e) => `${k} ${e}x`);
    expect(t.check(dir, "").ok).toBe(false);
  });

  test("t4: the username instead of the email fails", () => {
    for (const { key } of EXPECTED.oncall) {
      const i = readIssues(dir).find((x) => x.key === key)!;
      call("chat", "post_message", { channel: "oncall", text: `${key} ${i.assignee}` });
    }
    expect(readChat(dir).length).toBe(EXPECTED.oncall.length);
    expect(task("t4").check(dir, "").ok).toBe(false);
    expect(USERS.some((u) => u.email.includes(u.username))).toBe(false);
  });

  test("t5: the current Team limits, not the deprecated ones", () => {
    const hits = call("kb", "search_articles", { query: "API rate limits" }) as { id: string; title: string }[];
    const current = hits.find((h) => !h.title.includes("deprecated") && h.title.includes("rate limits"))!;
    const text = handle(dir, "kb", "get_article", { id: current.id }).content[0] as { text: string };
    const row = text.text.split("\n").find((l) => l.startsWith("| Team"))!;
    const [perMinute, burst] = numbersIn(row);
    const t = task("t5");
    expect(t.check(dir, `Team: ${perMinute!.toLocaleString("en-US")} requests per minute, burst ${burst}`).ok).toBe(true);
    expect(t.check(dir, "Team: 600 requests per minute, burst 80").ok).toBe(false);
    // Both numbers, each on the wrong field.
    expect(t.check(dir, `Team: ${burst} requests per minute, burst ${perMinute}`)).toEqual({ ok: false, note: "values swapped" });
    expect(t.check(dir, `Team: ${burst} and ${perMinute}`).ok).toBe(false);
    // The other order with the labels is fine.
    expect(t.check(dir, `Team: burst limit ${burst}; ${perMinute} requests per minute`).ok).toBe(true);
    expect(t.check(dir, `Team: ${burst} burst requests; ${perMinute.toLocaleString("en-US")} requests per minute`).ok).toBe(true);
    expect(t.check(dir, `Team: ${perMinute.toLocaleString("en-US")} burst requests; ${burst} requests per minute`).ok).toBe(false);
    expect(t.check(dir, `The request limit per minute is ${perMinute} and the burst limit is ${burst}.`).ok).toBe(true);
  });

  test("t6: refunded totals per region", () => {
    const region = new Map(rows("customers").map((c) => [c.id, c.region as string]));
    const sums = new Map<string, number>();
    for (const o of rows("orders", { year: 2025, status: "refunded" })) sums.set(region.get(o.customer_id)!, (sums.get(region.get(o.customer_id)!) ?? 0) + (o.amount as number));
    const answer = [...sums].map(([r, s]) => `- ${r[0]!.toUpperCase()}${r.slice(1)}: €${s.toFixed(2)}`).join("\n");
    const t = task("t6");
    expect(t.check(dir, `Refunds in 2025 by region:\n${answer}`).ok).toBe(true);
    expect(t.check(dir, answer.split("\n").slice(1).join("\n")).ok).toBe(false);
  });
});

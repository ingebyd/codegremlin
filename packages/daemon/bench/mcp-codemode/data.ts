// Data of the fake MCP servers (MCP-053): a tracker, a database, a knowledge base. Built from a fixed seed,
// so the servers, the task checks and their tests see the same records every time.

/** Deterministic PRNG (mulberry32). */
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

const WORDS = (
  "the a customer report shows that when page loads slowly after login the cart button stays disabled until refresh " +
  "steps to reproduce open checkout select saved card press pay observe spinner expected order confirmation actual " +
  "timeout error in console network tab shows retry storm on api gateway affects mobile safari and chrome desktop " +
  "workaround clear cookies logs attached see comment from support team priority discussed in triage meeting"
).split(" ");

function sentence(r: () => number, words: number): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++) out.push(pick(r, WORDS));
  const s = out.join(" ");
  return s[0]!.toUpperCase() + s.slice(1) + ".";
}

function paragraph(r: () => number, chars: number): string {
  let s = "";
  while (s.length < chars) s += (s ? " " : "") + sentence(r, 8 + Math.floor(r() * 10));
  return s;
}

// ---- users (database table `users`, tracker assignees) ----

export interface User {
  username: string;
  name: string;
  email: string;
  team: string;
}

const FIRST = ["Anna", "Boris", "Chen", "Dana", "Emil", "Farah", "Gleb", "Hana", "Ivan", "Jonas", "Kira", "Liam", "Maya", "Nils", "Olga"];
const LAST = ["Petrova", "Quinn", "Rossi", "Sato", "Tanaka", "Ulman", "Varga", "Weber", "Xu", "Young"];
const TEAMS = ["payments", "storefront", "mobile", "platform"];

export const USERS: User[] = (() => {
  const r = rng(11);
  const out: User[] = [];
  const seen = new Set<string>();
  while (out.length < 30) {
    const first = pick(r, FIRST);
    const last = pick(r, LAST);
    const username = `${first[0]!.toLowerCase()}${last.toLowerCase()}`;
    if (seen.has(username)) continue;
    seen.add(username);
    // The email is not derivable from the username: the model has to look it up.
    const email = `${first.toLowerCase()}.${last.toLowerCase()}${out.length % 3 === 0 ? out.length : ""}@corp.example`;
    out.push({ username, name: `${first} ${last}`, email, team: pick(r, TEAMS) });
  }
  return out;
})();

// ---- tracker ----

export interface Issue {
  key: string;
  project: string;
  title: string;
  state: "open" | "closed";
  priority: "p1" | "p2" | "p3" | "p4";
  labels: string[];
  assignee: string;
  updated: string;
  body: string;
}

export const LABELS = ["bug", "feature", "login", "checkout", "search", "ui", "perf"] as const;
export const PROJECTS = { SHOP: 240, PAY: 60, MOB: 100 } as const;

const TOPICS = ["cart", "checkout", "search results", "login form", "order history", "refund flow", "product page", "push notifications"];
const PROBLEMS = ["fails on retry", "is slow", "shows wrong total", "crashes on submit", "loses state", "has broken layout", "times out", "ignores locale"];

export function makeIssues(): Issue[] {
  const r = rng(42);
  const out: Issue[] = [];
  for (const [project, count] of Object.entries(PROJECTS)) {
    for (let i = 1; i <= count; i++) {
      const labels = new Set<string>();
      if (r() < 0.3) labels.add("bug");
      else labels.add("feature");
      for (const l of LABELS.slice(2)) if (r() < 0.15) labels.add(l);
      const month = 1 + Math.floor(r() * 12);
      const day = 1 + Math.floor(r() * 28);
      out.push({
        key: `${project}-${i}`,
        project,
        title: `${pick(r, TOPICS)[0]!.toUpperCase()}${pick(r, TOPICS).slice(1)} ${pick(r, PROBLEMS)}`,
        state: r() < 0.6 ? "open" : "closed",
        priority: pick(r, ["p1", "p2", "p3", "p4"] as const),
        labels: [...labels],
        assignee: pick(r, USERS).username,
        updated: `2025-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
        body: paragraph(r, 200 + Math.floor(r() * 150)),
      });
    }
  }
  return out;
}

// ---- database ----

export interface Customer {
  id: number;
  name: string;
  region: string;
  segment: string;
  email: string;
}

export interface Order {
  id: number;
  customer_id: number;
  year: number;
  status: "paid" | "refunded" | "pending";
  amount: number;
  created: string;
  note: string;
}

export const REGIONS = ["north", "south", "east", "west", "central"] as const;
const COMPANIES = ["Acme", "Globex", "Initech", "Umbrella", "Hooli", "Vandelay", "Stark", "Wayne", "Tyrell", "Cyberdyne", "Soylent", "Wonka"];
const SUFFIX = ["Ltd", "GmbH", "Inc", "Group", "Labs"];

export const CUSTOMERS: Customer[] = (() => {
  const r = rng(7);
  const out: Customer[] = [];
  const seen = new Set<string>();
  while (out.length < 60) {
    const name = `${pick(r, COMPANIES)} ${pick(r, ["North", "Blue", "Prime", "Rapid", "Solid", "Bright"])} ${pick(r, SUFFIX)}`;
    if (seen.has(name)) continue;
    seen.add(name);
    const id = 1000 + out.length;
    out.push({ id, name, region: pick(r, REGIONS), segment: pick(r, ["smb", "mid", "enterprise"]), email: `billing${id}@${name.split(" ")[0]!.toLowerCase()}.example` });
  }
  return out;
})();

export const ORDERS: Order[] = (() => {
  const r = rng(99);
  const out: Order[] = [];
  for (let i = 0; i < 520; i++) {
    const year = r() < 0.55 ? 2025 : 2024;
    const s = r();
    const month = 1 + Math.floor(r() * 12);
    out.push({
      id: 50_000 + i,
      customer_id: pick(r, CUSTOMERS).id,
      year,
      status: s < 0.75 ? "paid" : s < 0.88 ? "refunded" : "pending",
      // Cents first: two-decimal amounts that add up exactly.
      amount: Math.round(2_000 + r() * 400_000) / 100,
      created: `${year}-${String(month).padStart(2, "0")}-${String(1 + Math.floor(r() * 28)).padStart(2, "0")}`,
      note: paragraph(r, 40 + Math.floor(r() * 40)),
    });
  }
  return out;
})();

export const TABLES = {
  customers: { rows: () => CUSTOMERS as unknown as Record<string, unknown>[], columns: { id: "integer", name: "text", region: "text", segment: "text", email: "text" } },
  orders: {
    rows: () => ORDERS as unknown as Record<string, unknown>[],
    columns: { id: "integer", customer_id: "integer (customers.id)", year: "integer", status: "text: paid | refunded | pending", amount: "numeric (EUR)", created: "date", note: "text" },
  },
  users: { rows: () => USERS as unknown as Record<string, unknown>[], columns: { username: "text", name: "text", email: "text", team: "text" } },
} as const;

// ---- knowledge base ----

export interface Article {
  id: string;
  title: string;
  text: string;
}

/** The current limits (the answer of the rate limit task). The deprecated article has other numbers. */
export const RATE_LIMITS = {
  Free: { perMinute: 60, burst: 10 },
  Team: { perMinute: 1200, burst: 150 },
  Business: { perMinute: 6000, burst: 600 },
  Enterprise: { perMinute: 30000, burst: 2500 },
} as const;
const OLD_LIMITS = { Free: [30, 5], Team: [600, 80], Business: [3000, 300] } as const;

export const ARTICLES: Article[] = (() => {
  const r = rng(5);
  const filler = (n: number) => Array.from({ length: n }, () => paragraph(r, 500)).join("\n\n");
  const table = (rows: [string, number, number][]) => ["| Plan | Requests per minute | Burst |", "|---|---|---|", ...rows.map(([p, m, b]) => `| ${p} | ${m} | ${b} |`)].join("\n");
  const list: Article[] = [
    {
      id: "KB-1042",
      title: "API rate limits by plan (current)",
      text: [
        "# API rate limits by plan",
        "Updated 2025-09-01. This article replaces KB-0311.",
        filler(4),
        "## Limits",
        table(Object.entries(RATE_LIMITS).map(([p, l]) => [p, l.perMinute, l.burst])),
        "Burst is the number of requests allowed in any one second above the per-minute average.",
        filler(6),
      ].join("\n\n"),
    },
    {
      id: "KB-0311",
      title: "API rate limits (2023, deprecated)",
      text: ["# API rate limits (deprecated)", "Deprecated: see KB-1042 for current limits.", filler(3), table(Object.entries(OLD_LIMITS).map(([p, [m, b]]) => [p, m, b])), filler(4)].join("\n\n"),
    },
  ];
  const titles = ["Webhooks: retries and signatures", "SSO with SAML", "Exporting invoices", "Rotating API keys", "Pagination in list endpoints", "Error codes reference", "Sandbox environment", "Data retention policy", "Audit log events", "Rate limit headers explained"];
  titles.forEach((title, i) => list.push({ id: `KB-${2000 + i}`, title, text: [`# ${title}`, filler(8)].join("\n\n") }));
  return list;
})();

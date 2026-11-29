// Fake MCP servers of the MCP-053 benchmark: their tools and what the tools do. Ten core tools (a tracker, a
// database, a chat, a knowledge base) carry the tasks; filler tools with long descriptions, spread over the
// same servers and two more, bring the total to the measured counts (10, 25, 50). `fake-server.ts` serves
// one server over stdio with these handlers; the tests call them in process.
//
// State that the tasks change (tracker issues, chat messages) lives in JSON files in a state folder, so
// a check reads what the model did after the run, and every call is logged with the bytes it returned.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { ARTICLES, TABLES, makeIssues, type Issue } from "./data.ts";

export const SERVERS = ["tracker", "db", "chat", "kb", "calendar", "ci"] as const;
export type ServerName = (typeof SERVERS)[number];

/** Tool counts the benchmark measures. */
export const TOOL_COUNTS = [10, 25, 50] as const;

const ISSUE_SCHEMA = {
  type: "object",
  properties: {
    key: { type: "string" },
    project: { type: "string" },
    title: { type: "string" },
    state: { type: "string" },
    priority: { type: "string" },
    labels: { type: "array", items: { type: "string" } },
    assignee: { type: "string", description: "Username" },
    updated: { type: "string" },
    body: { type: "string" },
  },
};

const RO = { readOnlyHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false };

/** The tools the tasks need: always there. */
export const CORE_TOOLS: Record<ServerName, Tool[]> = {
  tracker: [
    {
      name: "search_issues",
      description:
        "Searches the issues of one tracker project. Filters: state, a single label, and free text in the title and body. Returns the matching issues with all their fields (title, state, priority, labels, assignee username, last update, body), newest first, a page at a time: use offset and next_offset to read further pages.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project key: SHOP, PAY or MOB" },
          state: { type: "string", enum: ["open", "closed", "all"], description: "Default all" },
          label: { type: "string", description: "Only issues with this label" },
          text: { type: "string", description: "Words that must appear in the title or body" },
          limit: { type: "number", description: "Page size, default 50, at most 100" },
          offset: { type: "number", description: "Default 0" },
        },
        required: ["project"],
      },
      outputSchema: {
        type: "object",
        properties: { total: { type: "number" }, offset: { type: "number" }, next_offset: { type: ["number", "null"] }, issues: { type: "array", items: ISSUE_SCHEMA } },
      },
      annotations: RO,
    },
    {
      name: "get_issue",
      description: "Returns one issue by key (for example SHOP-12) with all its fields and comments.",
      inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      annotations: RO,
    },
    {
      name: "update_issue",
      description:
        "Changes fields of one issue. Only the fields given change. `labels` replaces the whole label list (pass every label the issue should keep). Returns the updated issue.",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string" },
          labels: { type: "array", items: { type: "string" }, description: "The complete new label list" },
          state: { type: "string", enum: ["open", "closed"] },
          priority: { type: "string", enum: ["p1", "p2", "p3", "p4"] },
          assignee: { type: "string", description: "Username" },
        },
        required: ["key"],
      },
      annotations: WRITE,
    },
    {
      name: "add_comment",
      description: "Adds a comment to an issue.",
      inputSchema: { type: "object", properties: { key: { type: "string" }, text: { type: "string" } }, required: ["key", "text"] },
      annotations: WRITE,
    },
  ],
  db: [
    { name: "list_tables", description: "Lists the tables of the company database with their row counts.", inputSchema: { type: "object", properties: {} }, annotations: RO },
    {
      name: "describe_table",
      description: "Returns the columns of a table with their types and what they reference.",
      inputSchema: { type: "object", properties: { table: { type: "string" } }, required: ["table"] },
      annotations: RO,
    },
    {
      name: "query",
      description:
        "Reads rows of one table. `where` keeps rows whose columns equal the given values (all must match). Returns JSON text: {table, total, offset, next_offset, rows}; next_offset is null on the last page. No joins or aggregates: read the rows and combine them yourself.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string" },
          where: { type: "object", description: 'Column equality filters, e.g. {"year": 2025, "status": "paid"}' },
          columns: { type: "array", items: { type: "string" }, description: "Columns to return, default all" },
          limit: { type: "number", description: "Rows per page, default 50, at most 100" },
          offset: { type: "number", description: "Default 0" },
        },
        required: ["table"],
      },
      annotations: RO,
    },
  ],
  chat: [
    {
      name: "post_message",
      description: "Posts a message to a chat channel (general, oncall, payments, random).",
      inputSchema: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" } }, required: ["channel", "text"] },
      annotations: WRITE,
    },
  ],
  kb: [
    {
      name: "search_articles",
      description: "Searches the knowledge base. Returns JSON text with the best matches: id, title and the first lines of each article.",
      inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number", description: "Default 5" } }, required: ["query"] },
      annotations: RO,
    },
    {
      name: "get_article",
      description: "Returns the full text of a knowledge base article (Markdown) by id, for example KB-1042.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: RO,
    },
  ],
  calendar: [],
  ci: [],
};

/** Filler tools: plausible, mostly beside the tasks, with long descriptions as real servers have. Order: as they are added. */
const FILLER_SPECS: [ServerName, string, string, Record<string, string>][] = [
  ["tracker", "list_projects", "Lists the tracker projects the token can see, with their keys, leads and issue counts", {}],
  ["calendar", "list_events", "Lists calendar events in a time range for one or more calendars, expanding recurring events", { calendar: "string", from: "string", to: "string" }],
  ["ci", "list_pipelines", "Lists recent CI pipelines of a repository with their status, branch, commit and duration", { repo: "string", branch: "string" }],
  ["db", "explain_query", "Explains how the database would execute a query on a table with the given filters, with the estimated cost", { table: "string" }],
  ["chat", "list_channels", "Lists the chat channels with their topic, member count and whether the caller is a member", {}],
  ["kb", "list_categories", "Lists the knowledge base categories with the number of articles in each", {}],
  ["tracker", "list_labels", "Lists the labels used in a project with their colors and how many issues carry each", { project: "string" }],
  ["calendar", "create_event", "Creates a calendar event with attendees, a location and an optional video link", { title: "string", start: "string", end: "string" }],
  ["ci", "get_job_log", "Returns the log of one CI job, optionally only the failing step, with ANSI colors removed", { job_id: "string" }],
  ["chat", "read_channel", "Returns the latest messages of a channel, newest first, with reactions and thread counts", { channel: "string", limit: "number" }],
  ["tracker", "list_milestones", "Lists the milestones of a project with their due dates and progress", { project: "string" }],
  ["db", "list_indexes", "Lists the indexes of a table and the columns they cover", { table: "string" }],
  ["kb", "get_article_history", "Returns the revision history of an article with authors and change summaries", { id: "string" }],
  ["calendar", "find_free_slots", "Finds time slots where all given people are free within working hours", { people: "string", duration_minutes: "number" }],
  ["ci", "retry_job", "Retries a failed CI job with the same commit and variables", { job_id: "string" }],
  ["tracker", "assign_issue", "Assigns an issue to a user, replacing the current assignee, and notifies them", { key: "string", assignee: "string" }],
  ["chat", "add_reaction", "Adds an emoji reaction to a message", { channel: "string", message_id: "string", emoji: "string" }],
  ["tracker", "link_issues", "Links two issues with a relation such as blocks, duplicates or relates to", { from: "string", to: "string", relation: "string" }],
  ["calendar", "update_event", "Changes an existing event: time, title, attendees or location", { event_id: "string" }],
  ["db", "table_stats", "Returns statistics of a table: row count, size on disk, last vacuum and analyze", { table: "string" }],
  ["chat", "search_messages", "Searches messages across channels the caller can read, with date and author filters", { query: "string" }],
  ["ci", "list_artifacts", "Lists the artifacts a CI pipeline produced, with sizes and expiry dates", { pipeline_id: "string" }],
  ["tracker", "list_comments", "Lists the comments of an issue, oldest first, with authors and edit history", { key: "string" }],
  ["kb", "suggest_related", "Suggests articles related to the given one by content similarity", { id: "string" }],
  ["calendar", "delete_event", "Deletes an event and notifies the attendees", { event_id: "string" }],
  ["tracker", "watch_issue", "Subscribes the caller to notifications about an issue", { key: "string" }],
  ["chat", "get_user_presence", "Returns whether a user is online, away or in do-not-disturb mode", { username: "string" }],
  ["ci", "cancel_pipeline", "Cancels a running pipeline and all its pending jobs", { pipeline_id: "string" }],
  ["db", "export_table", "Starts an export of a table to CSV in the shared storage; returns an export id", { table: "string" }],
  ["tracker", "export_issues", "Starts an export of a project's issues to CSV; returns an export id to poll", { project: "string" }],
  ["chat", "pin_message", "Pins a message in its channel", { channel: "string", message_id: "string" }],
  ["calendar", "list_calendars", "Lists the calendars the caller can see, with owners and time zones", {}],
  ["kb", "create_draft", "Creates a draft article for review by the knowledge base editors", { title: "string", text: "string" }],
  ["ci", "get_pipeline", "Returns one pipeline with its stages, jobs and their statuses", { pipeline_id: "string" }],
  ["tracker", "get_project", "Returns one project with its workflow states, components and default assignees", { project: "string" }],
  ["chat", "schedule_message", "Schedules a message to be posted to a channel at a given time", { channel: "string", text: "string", at: "string" }],
  ["db", "list_views", "Lists the saved views of the database with their definitions", {}],
  ["calendar", "respond_to_event", "Accepts, declines or tentatively accepts an invitation", { event_id: "string", response: "string" }],
  ["ci", "list_runners", "Lists the CI runners with their tags, status and current job", {}],
  ["tracker", "bulk_export_status", "Returns the status of an issue export started earlier", { export_id: "string" }],
];

const LONG_NOTE =
  " Results respect the caller's permissions: items the token cannot see are left out silently. Large results are paginated; pass the cursor from the previous page to continue. Times are ISO 8601 in UTC unless a time zone is given. Rate limited per token; on HTTP 429 wait for the time in the Retry-After header.";

export const FILLER_TOOLS: (Tool & { server: ServerName })[] = FILLER_SPECS.map(([server, name, description, props]) => ({
  server,
  name,
  description: `${description}.${LONG_NOTE}`,
  inputSchema: { type: "object", properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])) },
  annotations: name.startsWith("list") || name.startsWith("get") || name.startsWith("find") || name.startsWith("search") ? RO : WRITE,
}));

export const CORE_COUNT = Object.values(CORE_TOOLS).reduce((n, l) => n + l.length, 0);

/** Tools of each server when the MCP servers have `total` tools in all (servers with none are left out). */
export function serverPlan(total: number): Partial<Record<ServerName, Tool[]>> {
  if (total < CORE_COUNT || total > CORE_COUNT + FILLER_TOOLS.length) throw new Error(`tool count ${total}: from ${CORE_COUNT} to ${CORE_COUNT + FILLER_TOOLS.length}`);
  const plan: Partial<Record<ServerName, Tool[]>> = {};
  for (const s of SERVERS) if (CORE_TOOLS[s].length) plan[s] = [...CORE_TOOLS[s]];
  for (const { server, ...tool } of FILLER_TOOLS.slice(0, total - CORE_COUNT)) (plan[server] ??= []).push(tool);
  return plan;
}

// ---- state ----

export interface ChatMessage {
  channel: string;
  text: string;
}

export interface CallLogEntry {
  server: string;
  tool: string;
  /** Bytes of the result's text (what a direct call would put in the context before the daemon's cut). */
  bytes: number;
  isError: boolean;
}

export const CHANNELS = ["general", "oncall", "payments", "random"];

export function readIssues(stateDir: string): Issue[] {
  const path = join(stateDir, "tracker.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Issue[]) : makeIssues();
}

export function readChat(stateDir: string): ChatMessage[] {
  const path = join(stateDir, "chat.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ChatMessage[]) : [];
}

export function readCalls(stateDir: string): CallLogEntry[] {
  const path = join(stateDir, "calls.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as CallLogEntry);
}

// ---- handlers ----

type Args = Record<string, unknown>;

const text = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }] });
const json = (v: unknown): CallToolResult => text(JSON.stringify(v));
const fail = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }], isError: true });

function page(args: Args): { limit: number; offset: number } | string {
  const limit = args.limit === undefined ? 50 : Number(args.limit);
  const offset = args.offset === undefined ? 0 : Number(args.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return "limit must be an integer from 1 to 100";
  if (!Number.isInteger(offset) || offset < 0) return "offset must be a non-negative integer";
  return { limit, offset };
}

function tracker(stateDir: string, tool: string, args: Args): CallToolResult {
  const issues = readIssues(stateDir);
  const save = () => writeFileSync(join(stateDir, "tracker.json"), JSON.stringify(issues));
  const find = (key: unknown) => issues.find((i) => i.key === key);
  switch (tool) {
    case "search_issues": {
      const project = String(args.project ?? "");
      if (!issues.some((i) => i.project === project)) return fail(`unknown project ${JSON.stringify(project)} (SHOP, PAY, MOB)`);
      const p = page(args);
      if (typeof p === "string") return fail(p);
      const state = (args.state as string | undefined) ?? "all";
      if (!["open", "closed", "all"].includes(state)) return fail("state must be open, closed or all");
      const words = typeof args.text === "string" ? args.text.toLowerCase().split(/\s+/).filter(Boolean) : [];
      const hits = issues
        .filter((i) => i.project === project && (state === "all" || i.state === state))
        .filter((i) => args.label === undefined || i.labels.includes(String(args.label)))
        .filter((i) => words.every((w) => `${i.title} ${i.body}`.toLowerCase().includes(w)))
        .sort((a, b) => b.updated.localeCompare(a.updated) || a.key.localeCompare(b.key, "en", { numeric: true }));
      const slice = hits.slice(p.offset, p.offset + p.limit);
      const next = p.offset + p.limit < hits.length ? p.offset + p.limit : null;
      const result = { total: hits.length, offset: p.offset, next_offset: next, issues: slice };
      return { ...json(result), structuredContent: result };
    }
    case "get_issue": {
      const i = find(args.key);
      return i ? json({ ...i, comments: [{ author: "support", text: "Customer reported this again today." }] }) : fail(`no issue ${String(args.key)}`);
    }
    case "update_issue": {
      const i = find(args.key);
      if (!i) return fail(`no issue ${String(args.key)}`);
      if (args.labels !== undefined) {
        if (!Array.isArray(args.labels) || !args.labels.every((l) => typeof l === "string")) return fail("labels must be an array of strings");
        i.labels = [...new Set(args.labels as string[])];
      }
      if (args.state !== undefined) {
        if (args.state !== "open" && args.state !== "closed") return fail("state must be open or closed");
        i.state = args.state;
      }
      if (args.priority !== undefined) i.priority = args.priority as Issue["priority"];
      if (args.assignee !== undefined) i.assignee = String(args.assignee);
      save();
      return json(i);
    }
    case "add_comment": {
      const i = find(args.key);
      if (!i) return fail(`no issue ${String(args.key)}`);
      return json({ ok: true, key: i.key, comment_id: `c-${Date.now() % 100000}` });
    }
  }
  return filler("tracker", tool);
}

function db(tool: string, args: Args): CallToolResult {
  const tables = TABLES as Record<string, { rows: () => Record<string, unknown>[]; columns: Record<string, string> }>;
  switch (tool) {
    case "list_tables":
      return json(Object.entries(tables).map(([name, t]) => ({ table: name, rows: t.rows().length })));
    case "describe_table": {
      const t = tables[String(args.table)];
      return t ? json({ table: args.table, columns: t.columns }) : fail(`no table ${String(args.table)} (${Object.keys(tables).join(", ")})`);
    }
    case "query": {
      const t = tables[String(args.table)];
      if (!t) return fail(`no table ${String(args.table)} (${Object.keys(tables).join(", ")})`);
      const p = page(args);
      if (typeof p === "string") return fail(p);
      const where = args.where ?? {};
      if (typeof where !== "object" || where === null || Array.isArray(where)) return fail("where must be an object of column values");
      for (const c of Object.keys(where)) if (!(c in t.columns)) return fail(`no column ${c} in ${String(args.table)}`);
      const cols = args.columns === undefined ? undefined : (args.columns as unknown[]).map(String);
      for (const c of cols ?? []) if (!(c in t.columns)) return fail(`no column ${c} in ${String(args.table)}`);
      // Loose equality on the text form: a model may send 2025 or "2025".
      const rows = t.rows().filter((r) => Object.entries(where as Args).every(([k, v]) => String(r[k]) === String(v)));
      const slice = rows.slice(p.offset, p.offset + p.limit).map((r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : r));
      return json({ table: args.table, total: rows.length, offset: p.offset, next_offset: p.offset + p.limit < rows.length ? p.offset + p.limit : null, rows: slice });
    }
  }
  return filler("db", tool);
}

function chat(stateDir: string, tool: string, args: Args): CallToolResult {
  if (tool === "post_message") {
    const channel = String(args.channel ?? "").replace(/^#/, "");
    if (!CHANNELS.includes(channel)) return fail(`no channel ${JSON.stringify(args.channel)} (${CHANNELS.join(", ")})`);
    if (typeof args.text !== "string" || !args.text.trim()) return fail("text is required");
    const messages = readChat(stateDir);
    messages.push({ channel, text: args.text });
    writeFileSync(join(stateDir, "chat.json"), JSON.stringify(messages));
    return json({ ok: true, channel, message_id: `m-${messages.length}` });
  }
  return filler("chat", tool);
}

function kb(tool: string, args: Args): CallToolResult {
  switch (tool) {
    case "search_articles": {
      const words = String(args.query ?? "").toLowerCase().split(/\W+/).filter((w) => w.length > 1);
      const limit = args.limit === undefined ? 5 : Math.max(1, Math.min(20, Number(args.limit) || 5));
      const scored = ARTICLES.map((a) => ({ a, score: words.reduce((n, w) => n + (a.title.toLowerCase().includes(w) ? 3 : 0) + (a.text.toLowerCase().includes(w) ? 1 : 0), 0) }))
        .filter((x) => x.score > 0)
        .sort((x, y) => y.score - x.score || x.a.id.localeCompare(y.a.id))
        .slice(0, limit);
      return json(scored.map(({ a }) => ({ id: a.id, title: a.title, snippet: a.text.split("\n\n").slice(0, 2).join(" ").slice(0, 300) })));
    }
    case "get_article": {
      const a = ARTICLES.find((x) => x.id === args.id);
      return a ? text(a.text) : fail(`no article ${String(args.id)}`);
    }
  }
  return filler("kb", tool);
}

function filler(server: string, tool: string): CallToolResult {
  if (!FILLER_TOOLS.some((t) => t.server === server && t.name === tool)) return fail(`unknown tool ${tool}`);
  return json({ ok: true, server, tool, items: [], note: "nothing matches in this workspace" });
}

/** Runs a tool of a server against the state in `stateDir` and logs the call there. */
export function handle(stateDir: string, server: ServerName, tool: string, args: Args = {}): CallToolResult {
  let result: CallToolResult;
  try {
    result =
      server === "tracker" ? tracker(stateDir, tool, args) : server === "db" ? db(tool, args) : server === "chat" ? chat(stateDir, tool, args) : server === "kb" ? kb(tool, args) : filler(server, tool);
  } catch (err) {
    result = fail(`internal error: ${(err as Error).message}`);
  }
  const bytes = result.content.reduce((n, c) => n + (c.type === "text" ? Buffer.byteLength(c.text) : 0), 0);
  const entry: CallLogEntry = { server, tool, bytes, isError: result.isError === true };
  appendFileSync(join(stateDir, "calls.jsonl"), `${JSON.stringify(entry)}\n`);
  return result;
}

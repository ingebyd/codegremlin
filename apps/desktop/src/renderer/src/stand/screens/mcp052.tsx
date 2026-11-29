// MCP-052 screens (not in design.pen, no preview: built from the transcript's parts): a direct MCP call
// with mcp_search / mcp_describe rows, a script with its calls (running and finished), and MCP permission
// cards (a direct call, and a script's call inside the script's block). Fixtures are client messages and
// tool call states, turned into items by the app's code.
import type { ChatMessage, NestedCallState, PermissionRequest, ToolCallState } from "@code-gremlin/client";
import { toolCallKey } from "@code-gremlin/client";
import { ChatCard } from "@/features/chat/ChatCard";
import { TranscriptView, transcriptItems, type TranscriptItem } from "@/features/transcript";
import { withPermission } from "@/features/transcript/model";
import { ScriptBlock } from "@/features/transcript/ScriptBlock";
import { nestedCallView, toolCallView } from "@/features/transcript/model";
import { AppShell } from "@/shell/AppShell";
import type { StandScreen } from "../types";
import { state } from "./transcript";

const T0 = 0;

function Chat({ items }: { items: TranscriptItem[] }) {
  return <AppShell sidebar={<div />} chat={<ChatCard header={null} transcript={<TranscriptView items={items} />} composer={<div style={{ height: 101 }} />} />} />;
}

/** A long server and tool name: the row cuts both, the arguments keep their place. */
const LONG = "mcp__company-knowledge-base-wiki__search_pages_by_full_text_and_labels";

/** Server and tool of each MCP tool name of the fixtures, as the daemon sends them (MCP-055: never parsed). */
const REFS: Record<string, { server: string; tool: string }> = {
  mcp__github__list_issues: { server: "github", tool: "list_issues" },
  mcp__github__create_issue: { server: "github", tool: "create_issue" },
  mcp__github__get_issue: { server: "github", tool: "get_issue" },
  mcp__linear__create_issue: { server: "linear", tool: "create_issue" },
  mcp__linear__search_issues: { server: "linear", tool: "search_issues" },
  mcp__linear__get_issue: { server: "linear", tool: "get_issue" },
  mcp__linear__update_issue: { server: "linear", tool: "update_issue" },
  [LONG]: { server: "company-knowledge-base-wiki", tool: "search_pages_by_full_text_and_labels" },
};
const withRef = (name: string) => (REFS[name] ? { mcp: REFS[name] } : {});

const call = (messageIndex: number, id: string, name: string, args: unknown, status: ToolCallState["status"], result?: string, calls?: NestedCallState[]): ToolCallState => ({
  key: toolCallKey(messageIndex, id),
  id,
  messageIndex,
  name,
  args,
  status,
  ...withRef(name),
  ...(result !== undefined ? { result } : {}),
  ...(calls ? { calls } : {}),
});

const assistant = (text: string, toolCalls: { id: string; name: string; args: unknown }[] = []): ChatMessage => ({
  role: "assistant",
  text,
  thinking: "",
  toolCalls: toolCalls.map((c) => ({ ...c, ...withRef(c.name) })),
  timestamp: T0,
});
const user = (text: string): ChatMessage => ({ role: "user", text, timestamp: T0 });

// ---- Direct MCP calls (Code Mode off) and the search tools (Code Mode on) ----

const SEARCH_RESULT = `3 of 41 MCP tools match "issue":
mcp.github.list_issues - List issues of a repository (read-only)
mcp.github.create_issue - Create an issue
mcp.linear.create_issue - Create a Linear issue
Arguments: mcp_describe({ tools: ["mcp.github.list_issues"] })`;

const DESCRIBE_RESULT = `\`\`\`ts
/** List issues of a repository */
mcp.github.list_issues(args: { repo: string; state?: "open" | "closed"; labels?: string[] }): Promise<Issue[]>;
\`\`\``;

const mcpCallsState = state(
  [
    user("Посмотри открытые issue про resume и заведи новую, если такой нет"),
    assistant("", [{ id: "s1", name: "mcp_search", args: { query: "issue" } }]),
    { role: "toolResult", toolCallId: "s1", toolName: "mcp_search", text: SEARCH_RESULT, isError: false, timestamp: T0 },
    assistant("", [{ id: "d1", name: "mcp_describe", args: { tools: ["mcp.github.list_issues", "mcp.github.create_issue"] } }]),
    { role: "toolResult", toolCallId: "d1", toolName: "mcp_describe", text: DESCRIBE_RESULT, isError: false, timestamp: T0 },
    assistant("", [{ id: "c1", name: "mcp__github__list_issues", args: { repo: "sherkhan/code-gremlin", state: "open", labels: ["resume"] } }]),
    { role: "toolResult", toolCallId: "c1", toolName: "mcp__github__list_issues", text: "[]", isError: false, timestamp: T0 },
    assistant("", [{ id: "c2", name: "mcp__linear__create_issue", args: { team: "GRM", title: "Resume теряет хвост событий" } }]),
    { role: "toolResult", toolCallId: "c2", toolName: "mcp__linear__create_issue", text: "MCP server linear: tool create_issue failed: 401 Unauthorized (sign in again)", isError: true, timestamp: T0 },
    assistant("", [{ id: "c3", name: "mcp__github__create_issue", args: { repo: "sherkhan/code-gremlin", title: "Resume теряет хвост событий после снапшота", labels: ["resume", "daemon"] } }]),
    { role: "toolResult", toolCallId: "c3", toolName: "mcp__github__create_issue", text: '{"number":128,"url":"https://github.com/sherkhan/code-gremlin/issues/128"}', isError: false, timestamp: T0 },
    assistant("", [{ id: "c4", name: LONG, args: { query: "resume tail replay", space: "ENG" } }]),
    { role: "toolResult", toolCallId: "c4", toolName: LONG, text: "2 pages", isError: false, timestamp: T0 },
    assistant("Открытых issue про resume нет. Linear не пустил: сервер просит войти заново. Issue #128 заведена в GitHub."),
  ],
  [
    call(1, "s1", "mcp_search", { query: "issue" }, "done", SEARCH_RESULT),
    call(3, "d1", "mcp_describe", { tools: ["mcp.github.list_issues", "mcp.github.create_issue"] }, "done", DESCRIBE_RESULT),
    call(5, "c1", "mcp__github__list_issues", { repo: "sherkhan/code-gremlin", state: "open", labels: ["resume"] }, "done", "[]"),
    call(7, "c2", "mcp__linear__create_issue", { team: "GRM", title: "Resume теряет хвост событий" }, "error", "MCP server linear: tool create_issue failed: 401 Unauthorized (sign in again)"),
    call(11, "c4", LONG, { query: "resume tail replay", space: "ENG" }, "done", "2 pages"),
    call(9, "c3", "mcp__github__create_issue", { repo: "sherkhan/code-gremlin", title: "Resume теряет хвост событий после снапшота", labels: ["resume", "daemon"] }, "done", '{"number":128,"url":"https://github.com/sherkhan/code-gremlin/issues/128"}'),
  ],
);

export const mcpCallScreen: StandScreen = {
  id: "mcp-call",
  title: "MCP: прямые вызовы, mcp_search и mcp_describe",
  task: "MCP-052",
  render: () => <Chat items={transcriptItems(mcpCallsState)} />,
};

// ---- A script with its calls ----

const CODE = `// Open issues about resume, and where the code that handles it lives
const issues = await mcp.github.list_issues({ repo: "sherkhan/code-gremlin", labels: ["resume"] });
const files = await bash("rg -l resumeSession packages/daemon/src");
const notes = await read("docs/resume.md");
const tickets = await mcp.linear.search_issues({ query: "resume" });
return { issues: issues.length, files: files.split("\\n"), tickets: tickets.length };`;

const nested = (n: number, name: string, args: unknown, status: NestedCallState["status"], error?: string): NestedCallState => ({
  id: `p.${n}`,
  name,
  args: JSON.stringify(args),
  status,
  ...withRef(name),
  ...(error ? { error } : {}),
});

const RUNNING_CALLS: NestedCallState[] = [
  nested(1, "mcp__github__list_issues", { repo: "sherkhan/code-gremlin", labels: ["resume"] }, "done"),
  nested(2, "bash", { command: "rg -l resumeSession packages/daemon/src" }, "done"),
  nested(3, "read", { path: "docs/resume.md" }, "error", "ENOENT: no such file or directory, open 'docs/resume.md'"),
  nested(4, "mcp__linear__search_issues", { query: "resume" }, "running"),
];

const scriptState = state(
  [
    user("Собери всё про resume: issue, код и тикеты"),
    assistant("", [{ id: "p", name: "script", args: { code: CODE } }]),
  ],
  [call(1, "p", "script", { code: CODE }, "running", undefined, RUNNING_CALLS)],
);

const SMALL_CODE = `const a = await mcp.github.get_issue({ repo: "sherkhan/code-gremlin", number: 128 });
return a.title;`;
const finished = toolCallView({ name: "script", args: { code: SMALL_CODE }, status: "done", result: '"Resume теряет хвост событий после снапшота"' });

export const mcpScriptScreen: StandScreen = {
  id: "mcp-script",
  title: "MCP: скрипт с вложенными вызовами",
  task: "MCP-052",
  render: () => (
    <Chat
      items={[
        { kind: "user", key: "u0", text: "Как называется issue #128?" },
        {
          kind: "custom",
          key: "finished",
          node: (
            <ScriptBlock
              call={finished}
              code={SMALL_CODE}
              calls={[nestedCallView({ id: "q.1", name: "mcp__github__get_issue", args: '{"repo":"sherkhan/code-gremlin","number":128}', status: "done", mcp: { server: "github", tool: "get_issue" } })]}
              defaultExpanded
            />
          ),
        },
        { kind: "text", key: "a0", text: "«Resume теряет хвост событий после снапшота»", live: false },
        ...transcriptItems(scriptState),
      ]}
    />
  ),
};

// ---- Permission cards ----

const DIRECT_REQUEST: PermissionRequest = {
  id: "r1",
  toolCallId: "c1",
  tool: "mcp__github__create_issue",
  args: { repo: "sherkhan/code-gremlin", title: "Resume теряет хвост событий" },
  dangerous: false,
  reasons: [{ code: "mcp_tool", params: { server: "github", tool: "create_issue" } }],
  alwaysRules: [{ kind: "mcpTool", scope: "global", server: "github", tool: "create_issue" }],
  project: "~/dev/Code-Gremlin",
  at: 0,
  mcp: { server: "github", scope: "global", tool: "create_issue" },
};

const SCRIPT_REQUEST: PermissionRequest = {
  ...DIRECT_REQUEST,
  id: "r2",
  toolCallId: "p.2",
  parentToolCallId: "p",
  tool: "mcp__linear__update_issue",
  args: { id: "GRM-41", state: "In Progress" },
  reasons: [{ code: "mcp_not_read_only", params: { server: "linear", tool: "update_issue" } }],
  alwaysRules: [{ kind: "mcpTool", scope: "global", server: "linear", tool: "update_issue" }],
  mcp: { server: "linear", scope: "global", tool: "update_issue" },
};

const PERM_CODE = `const issue = await mcp.linear.get_issue({ id: "GRM-41" });
await mcp.linear.update_issue({ id: issue.id, state: "In Progress" });`;

const permissionState = state(
  [
    user("Заведи issue про resume и переведи GRM-41 в работу"),
    assistant("", [{ id: "c1", name: "mcp__github__create_issue", args: DIRECT_REQUEST.args }]),
  ],
  [call(1, "c1", "mcp__github__create_issue", DIRECT_REQUEST.args, "running")],
);

const scriptPermissionState = state(
  [assistant("", [{ id: "p", name: "script", args: { code: PERM_CODE } }])],
  [
    call(0, "p", "script", { code: PERM_CODE }, "running", undefined, [
      nested(1, "mcp__linear__get_issue", { id: "GRM-41" }, "done"),
      nested(2, "mcp__linear__update_issue", { id: "GRM-41", state: "In Progress" }, "running"),
    ]),
  ],
);

export const mcpPermissionScreen: StandScreen = {
  id: "mcp-permission",
  title: "MCP: карточки разрешения (прямой вызов и вызов из скрипта)",
  task: "MCP-052",
  render: () => (
    <Chat
      items={[
        ...withPermission(transcriptItems(permissionState), { status: "waiting", permissionRequest: DIRECT_REQUEST }),
        // A second turn's script, waiting on one of its calls (a session waits for one card at a time:
        // two turns side by side only on the stand).
        ...withPermission(transcriptItems(scriptPermissionState), { status: "waiting", permissionRequest: SCRIPT_REQUEST }).map((it) => ({ ...it, key: `b-${it.key}` })),
      ]}
    />
  ),
};

export const mcp052Screens: StandScreen[] = [mcpCallScreen, mcpScriptScreen, mcpPermissionScreen];

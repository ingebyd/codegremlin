// MCP-051 stand screens: the «MCP» section of the settings (not in design.pen, built from screen 5's
// components): global servers in each state (one expanded with its tools), the project's `.mcp.json`
// servers (one waiting for approval), how tools reach the model; the server form; the approval dialog;
// «Правила Авто» with MCP rules.
import type { McpServerInfo, McpToolInfo, PermissionRulesState } from "@code-gremlin/client";
import { AutoRulesView } from "@/features/settings/autoRules/AutoRulesView";
import { ApproveDialog } from "@/features/settings/mcp/connected";
import { McpServerForm } from "@/features/settings/mcp/McpServerForm";
import { McpView, serverKey, type McpViewProps } from "@/features/settings/mcp/McpView";
import type { StandScreen } from "../types";
import { SettingsWindow } from "./settings";

const noop = () => {};

const TOOLS: McpToolInfo[] = [
  { name: "search_issues", description: "Search issues by text, label or assignee", inputSchema: {}, annotations: { readOnlyHint: true } },
  { name: "get_issue", description: "Read one issue with its comments", inputSchema: {}, annotations: { readOnlyHint: true } },
  { name: "create_issue", description: "Create an issue in a repository", inputSchema: {} },
  { name: "add_comment", description: "Comment on an issue or a pull request", inputSchema: {} },
  { name: "list_pull_requests", description: "List the open pull requests of a repository, newest first, with their checks", inputSchema: {}, annotations: { readOnlyHint: true } },
];

export const MCP_GLOBALS: McpServerInfo[] = [
  {
    name: "github",
    scope: "global",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: {},
    secretEnv: ["GITHUB_TOKEN"],
    state: { status: "ready", toolCount: 5 },
  },
  { name: "linear", scope: "global", transport: "http", url: "https://mcp.linear.app/mcp", headers: {}, secretHeaders: [], signedIn: false, state: { status: "needs_auth", error: { code: "mcp_unauthorized", params: { name: "linear" } } } },
  { name: "docs", scope: "global", transport: "http", url: "https://docs.example.com/mcp", headers: {}, secretHeaders: ["Authorization"], signedIn: true, state: { status: "idle" } },
  {
    name: "sqlite",
    scope: "global",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-sqlite", "--db-path", "~/data/app.db"],
    env: {},
    secretEnv: [],
    state: { status: "error", error: { code: "mcp_start_failed", params: { name: "sqlite" }, detail: "uvx: command not found" } },
  },
];

export const MCP_PROJECT: McpServerInfo[] = [
  {
    name: "playwright",
    scope: "project",
    transport: "stdio",
    command: "npx",
    args: ["@playwright/mcp@0.0.41"],
    env: { PLAYWRIGHT_BROWSERS_PATH: "0" },
    variables: ["HOME"],
    approved: false,
    configHash: "h1",
    state: { status: "needs_approval", error: { code: "mcp_needs_approval", params: { name: "playwright", project: "/Users/me/dev/Code-Gremlin" } } },
  },
  { name: "sentry", scope: "project", transport: "http", url: "https://mcp.sentry.dev/mcp", headerKeys: [], approved: true, configHash: "h2", signedIn: true, state: { status: "ready", toolCount: 12 } },
];

export function mcpProps(over: Partial<McpViewProps> = {}): McpViewProps {
  return {
    servers: MCP_GLOBALS,
    loaded: true,
    project: { name: "Code-Gremlin", path: "~/dev/Code-Gremlin", servers: MCP_PROJECT },
    expanded: new Set([serverKey(MCP_GLOBALS[0]!)]),
    tools: { [serverKey(MCP_GLOBALS[0]!)]: { tools: TOOLS } },
    settings: { mode: "auto", threshold: 20 },
    onToggle: noop,
    onRestart: noop,
    onEdit: noop,
    onLogin: noop,
    onLogout: noop,
    onOpenLogin: noop,
    onApprove: noop,
    onRevoke: noop,
    onAdd: noop,
    onMode: noop,
    onThreshold: noop,
    ...over,
  };
}

const RULES: PermissionRulesState = {
  defaultMode: "auto",
  auto: { allow: ["ls", "git status"], deny: ["rm -rf", "git push"] },
  projects: [
    {
      project: "/Users/me/dev/Code-Gremlin",
      rules: [
        { id: "r1", kind: "command", prefix: "pnpm add", createdAt: Date.UTC(2026, 10, 22, 12) },
        { id: "r2", kind: "mcpTool", scope: "global", server: "github", tool: "create_issue", createdAt: Date.UTC(2026, 10, 24, 12) },
        { id: "r3", kind: "mcpTool", scope: "project", server: "sentry", tool: "resolve_issue", createdAt: Date.UTC(2026, 10, 24, 13) },
      ],
    },
  ],
};

export const mcpScreens: StandScreen[] = [
  {
    id: "settings-mcp",
    title: "Настройки: MCP (нет в макете, MCP-051)",
    task: "MCP-051",
    render: () => (
      <SettingsWindow section="mcp">
        <McpView {...mcpProps({ logins: { [serverKey(MCP_GLOBALS[1]!)]: { status: "pending" } } })} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-mcp-empty",
    title: "Настройки: MCP без серверов и без сессии (MCP-051)",
    task: "MCP-051",
    render: () => (
      <SettingsWindow section="mcp">
        <McpView {...mcpProps({ servers: [], project: null, expanded: new Set(), tools: {}, settings: { mode: "direct", threshold: 20 } })} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-mcp-add",
    title: "Настройки: MCP, новый сервер (MCP-051)",
    task: "MCP-051",
    render: () => (
      <SettingsWindow section="mcp">
        <McpView {...mcpProps({ expanded: new Set(), addForm: <McpServerForm onSubmit={noop} onCancel={noop} /> })} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-mcp-edit",
    title: "Настройки: MCP, правка HTTP-сервера с токеном (MCP-051)",
    task: "MCP-051",
    render: () => (
      <SettingsWindow section="mcp">
        <McpView
          {...mcpProps({
            servers: [{ ...MCP_GLOBALS[2]!, headers: { "X-Team": "core" }, secretHeaders: ["Authorization", "X-Api-Key"] }, MCP_GLOBALS[0]!],
            expanded: new Set([serverKey(MCP_GLOBALS[2]!)]),
            tools: { [serverKey(MCP_GLOBALS[2]!)]: { tools: TOOLS.slice(0, 2) } },
            editForm: () => (
              <div style={{ paddingTop: 16 }}>
                <McpServerForm server={{ ...MCP_GLOBALS[2]!, headers: { "X-Team": "core" }, secretHeaders: ["Authorization", "X-Api-Key"] }} onSubmit={noop} onCancel={noop} onRemove={noop} />
              </div>
            ),
          })}
        />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-mcp-approve",
    title: "Настройки: MCP, подтверждение сервера из .mcp.json (MCP-051)",
    task: "MCP-051",
    render: () => (
      <SettingsWindow section="mcp">
        <McpView {...mcpProps()} />
        <ApproveDialog server={MCP_PROJECT[0]!} onConfirm={noop} onClose={noop} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-auto-rules-mcp",
    title: "Настройки: правила Авто с правилами MCP (MCP-051)",
    task: "MCP-051",
    render: () => (
      <SettingsWindow section="autoRules">
        <AutoRulesView rules={RULES} tilde={(p) => p.replace("/Users/me", "~")} onAdd={noop} onRemove={noop} onRemoveProjectRule={noop} onOpenDefaults={noop} />
      </SettingsWindow>
    ),
  },
];

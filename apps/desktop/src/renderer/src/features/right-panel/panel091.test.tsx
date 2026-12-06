// PANEL-091: «Среда» with the branch and worktree rows (a worktree session, one in place, one without a folder),
// and the «Инструменты» block: calls by tool from the transcript (MCP by `server/tool`, a script and its calls),
// bars against the most called tool, the total with its plural forms, folding, no block without calls.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ChatMessage, ServerMessage, SessionChanges, SessionMeta } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "./panelStore";
import { useChangesStore } from "@/features/changes/store";
import { countToolCalls } from "./toolCounts";
import { createI18n } from "@/i18n";
import type { AgentApi, UiPrefs } from "../../../../shared/api";

let saved: UiPrefs[];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  saved = [];
  window.agent = {
    daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

async function mount(d: FakeDaemon, lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  return within(screen.getByRole("tabpanel"));
}

const norm = (s: string | null) => (s ?? "").replace(/\s/g, " ");

const WORKTREE: Partial<SessionMeta> = {
  isolation: "worktree",
  branch: "agent/daemon-protocol",
  worktree: "/Users/me/.code-gremlin/worktrees/Code-Gremlin/s_7f3a",
  cwd: "/Users/me/.code-gremlin/worktrees/Code-Gremlin/s_7f3a",
};

test("«Среда» of a worktree session: the branch (mono) and the worktree with its folder", async () => {
  const panel = await mount(new FakeDaemon({ sessions: [session(WORKTREE)] }));
  const branch = panel.getByText("agent/daemon-protocol");
  expect(branch.className).toMatch(/mono/);
  expect(norm(panel.getByText("worktree").parentElement!.textContent)).toBe("worktrees_7f3a");
  const rows = [...screen.getByRole("tabpanel").querySelectorAll("section")[0]!.children].slice(1).map((x) => norm(x.textContent));
  expect(rows).toEqual(["Этот компьютер", "Code-Gremlin~/dev", "agent/daemon-protocol", "worktrees_7f3a", "qwen3.8-27bllama.app"]);
});

const changes = (branch: string | null): SessionChanges => ({ root: "/Users/me/dev/Code-Gremlin", branch, base: "abc", baseLabel: "HEAD", files: [], added: 0, deleted: 0 });

/** Answers the panel's last `changes` request (PANEL-093) with `branch` checked out in the session's folder. */
async function answerChanges(d: FakeDaemon, branch: string | null) {
  const reqId = d.of("changes").at(-1)!.reqId;
  await d.push({ t: "changes", reqId, id: "s1", changes: changes(branch) } as ServerMessage);
  await settle();
}

const envRows = () => [...screen.getByRole("tabpanel").querySelectorAll("section")[0]!.children].slice(1).map((x) => norm(x.textContent));

test("«Среда» of an in-place session: the branch checked out in its folder (from the changes), no worktree", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  // Before the changes come: no branch line (the metadata has none for an in-place session).
  expect(envRows()).toEqual(["Этот компьютер", "Code-Gremlin~/dev", "qwen3.8-27bllama.app"]);
  await answerChanges(d, "main");
  expect(envRows()).toEqual(["Этот компьютер", "Code-Gremlin~/dev", "main", "qwen3.8-27bllama.app"]);
});

test("«Среда» of an in-place session on a detached HEAD: no branch line", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  await answerChanges(d, null);
  expect(envRows()).toEqual(["Этот компьютер", "Code-Gremlin~/dev", "qwen3.8-27bllama.app"]);
});

test("«Среда» of a chat (POLISH-113), and of a session without a folder (now a chat): the model alone, no other tab but «Холст»", async () => {
  const dir = "/Users/me/.code-gremlin/scratch/s1";
  for (const s of [session({ scratch: true, repoRoot: dir, cwd: dir }), session({ chat: true, repoRoot: "", cwd: "" })]) {
    const panel = await mount(new FakeDaemon({ sessions: [s] }));
    expect(envRows()).toEqual(["qwen3.8-27bllama.app"]);
    expect(panel.queryByText("worktree")).toBeNull();
    expect(screen.getAllByRole("tab").map((x) => x.getAttribute("aria-label"))).toEqual(["Среда", "Холст"]);
    cleanup();
  }
});

const assistant = (toolCalls: { id: string; name: string; args: unknown; mcp?: { server: string; tool: string } }[], timestamp = 1): ChatMessage => ({
  role: "assistant",
  text: "",
  thinking: "",
  toolCalls,
  timestamp,
});
const result = (toolCallId: string, toolName: string, extra: Partial<Extract<ChatMessage, { role: "toolResult" }>> = {}): ChatMessage => ({
  role: "toolResult",
  toolCallId,
  toolName,
  text: "ok",
  isError: false,
  timestamp: 2,
  ...extra,
});

const MESSAGES: ChatMessage[] = [
  { role: "user", text: "go", timestamp: 0 } as ChatMessage,
  assistant([
    { id: "a", name: "read", args: { path: "a" } },
    { id: "b", name: "read", args: { path: "b" } },
    { id: "c", name: "bash", args: { command: "ls" } },
  ]),
  result("a", "read"),
  result("b", "read"),
  result("c", "bash", { isError: true }),
  assistant([
    { id: "d", name: "mcp__github__list_issues", args: {}, mcp: { server: "github", tool: "list_issues" } },
    { id: "e", name: "script", args: { code: "..." } },
  ]),
  result("d", "mcp__github__list_issues", { mcp: { server: "github", tool: "list_issues" } }),
  result("e", "script", {
    calls: [
      { id: "e.1", name: "mcp__github__list_issues", args: "{}", ok: true, mcp: { server: "github", tool: "list_issues" } },
      { id: "e.2", name: "read", args: "{}", ok: false, error: "ENOENT" },
    ],
  }),
];

test("counting: a row per tool, most called first, MCP by server/tool, a script and the calls it made", async () => {
  const panel = await mount(new FakeDaemon({ sessions: [session()], messages: { s1: MESSAGES } }));
  const head = panel.getByRole("button", { name: /Инструменты/, expanded: true });
  expect(norm(head.textContent)).toBe("Инструменты7 вызовов");
  const block = head.closest("section")!;
  const rows = within(block).getAllByRole("listitem");
  expect(rows.map((x) => norm(x.textContent))).toEqual(["read3", "github/list_issues2", "bash1", "script1"]);
  // Bars against the most called tool.
  const widths = rows.map((x) => (x.querySelector("[aria-hidden] > span") as HTMLElement).style.width);
  expect(widths[0]).toBe("100%");
  expect(parseFloat(widths[1]!)).toBeCloseTo(66.67, 1);
  expect(parseFloat(widths[2]!)).toBeCloseTo(33.33, 1);
  // A long name keeps its whole text in the tooltip.
  expect(within(rows[1]!).getByText("github/list_issues").getAttribute("title")).toBe("github/list_issues");
});

test("the block sits after «Контекст» and folds to the total, remembered", async () => {
  const context = { window: 1000, tokens: 100, threshold: 80, autoCompactAt: 800, categories: { messages: 100, toolOutput: 0, tools: 0, mcpTools: 0, systemPrompt: 0, buffer: 200, free: 700 } };
  const panel = await mount(new FakeDaemon({ sessions: [session({ context })], messages: { s1: MESSAGES } }));
  const titles = [...screen.getByRole("tabpanel").querySelectorAll("section > button")].map((x) => x.firstElementChild?.nextElementSibling?.textContent);
  expect(titles).toEqual(["Среда", "Контекст", "Инструменты"]);
  fireEvent.click(panel.getByRole("button", { name: /Инструменты/, expanded: true }));
  expect(saved.at(-1)?.rightPanel?.collapsed).toEqual(["tools"]);
  const head = panel.getByRole("button", { name: /Инструменты/, expanded: false });
  expect(norm(head.textContent)).toBe("Инструменты7 вызовов");
  expect(within(head.closest("section")!).queryByRole("listitem")).toBeNull();
});

test("plural forms of the total, ru and en", async () => {
  const ru = createI18n("ru");
  const en = createI18n("en");
  const ruCalls = (count: number) => ru.t("toolsBlock.calls", { count, n: String(count) });
  expect([1, 3, 5, 21, 22, 25, 11].map(ruCalls)).toEqual(["1 вызов", "3 вызова", "5 вызовов", "21 вызов", "22 вызова", "25 вызовов", "11 вызовов"]);
  expect([1, 2].map((count) => en.t("toolsBlock.calls", { count, n: String(count) }))).toEqual(["1 call", "2 calls"]);
  const panel = await mount(new FakeDaemon({ sessions: [session()], messages: { s1: [assistant([{ id: "a", name: "read", args: {} }]), result("a", "read")] } }), "en");
  expect(norm(panel.getByRole("button", { name: /Tools/ }).textContent)).toBe("Tools1 call");
});

test("no calls yet: no block", async () => {
  const panel = await mount(new FakeDaemon({ sessions: [session()], messages: { s1: [{ role: "user", text: "hi", timestamp: 0 } as ChatMessage] } }));
  expect(panel.getByText("Этот компьютер")).toBeTruthy();
  expect(panel.queryByRole("button", { name: /Инструменты/ })).toBeNull();
});

test("countToolCalls: equal counts by name", () => {
  const call = (key: string, name: string) => ({ key, id: key, messageIndex: 0, name, args: {}, status: "done" as const });
  expect(countToolCalls({ a: call("a", "write"), b: call("b", "edit") }).tools.map((x) => x.name)).toEqual(["edit", "write"]);
});

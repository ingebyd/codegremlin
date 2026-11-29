// MCP-052: MCP calls, `script` blocks with their calls (live and after a reload), mcp_search / mcp_describe
// rows and MCP permission cards (direct and from a script, bound to the script's block).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, PermissionRequest, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { PermissionCard } from "@/features/permissions/PermissionCard";
import { waitingRecap } from "@/features/permissions/text";
import { Transcript } from "./Transcript";
import { transcriptItems, withPermission, type TranscriptItem } from "./model";
import { resetStepGroups } from "./StepGroup";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => {
  // The rows themselves: every step group (POLISH-087) starts open.
  resetStepGroups(true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const box = this.hasAttribute("data-permission-card") ? { top: 100, bottom: 138, height: 38 } : { top: 0, bottom: 0, height: 0 };
    return { ...box, left: 0, right: 720, width: 720, x: 0, y: box.top, toJSON: () => ({}) } as DOMRect;
  });
  vi.stubGlobal("ResizeObserver", undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const assistant = (toolCalls: { id: string; name: string; args: unknown; mcp?: { server: string; tool: string } }[], timestamp = 1): ChatMessage => ({ role: "assistant", text: "", thinking: "", toolCalls, timestamp });
const result = (toolCallId: string, toolName: string, text: string, extra: Partial<Extract<ChatMessage, { role: "toolResult" }>> = {}): ChatMessage => ({
  role: "toolResult",
  toolCallId,
  toolName,
  text,
  isError: false,
  timestamp: 2,
  ...extra,
});

const CODE = `// issues of the repo
const issues = await mcp.github.list_issues({ repo: "a/b" });
const text = await read("README.md");
return issues.length;`;

const SCRIPT_CALL = assistant([{ id: "p", name: "script", args: { code: CODE } }]);
const SCRIPT_RESULT = result("p", "script", "3", {
  calls: [
    { id: "p.1", name: "mcp__github__list_issues", args: '{"repo":"a/b"}', ok: true, mcp: { server: "github", tool: "list_issues" } },
    { id: "p.2", name: "read", args: '{"path":"README.md"}', ok: false, error: "ENOENT: no such file README.md" },
  ],
});

const MCP_REQUEST: PermissionRequest = {
  id: "r1",
  toolCallId: "c1",
  tool: "mcp__github__create_issue",
  args: { repo: "a/b", title: "Падает resume" },
  dangerous: false,
  reasons: [{ code: "mcp_tool", params: { server: "github", tool: "create_issue" } }],
  alwaysRules: [{ kind: "mcpTool", scope: "global", server: "github", tool: "create_issue" }],
  project: "/p",
  at: 1,
  mcp: { server: "github", scope: "global", tool: "create_issue" },
};

function wrap(children: ReactNode, lng = ru) {
  return <I18nextProvider i18n={lng}>{children}</I18nextProvider>;
}

async function mount(d: FakeDaemon, id = "s1") {
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId={id} />}</DaemonProvider>));
  await settle();
  await act(async () => {
    await d.client.open(id).catch(() => {});
  });
  await settle();
}

describe("model", () => {

  test("a script call is one block with its code and calls; mcp_search counts its matches", () => {
    const items = transcriptItems({
      messages: [SCRIPT_CALL, SCRIPT_RESULT, assistant([{ id: "q", name: "mcp_search", args: { query: "issue", server: "github" } }], 3), result("q", "mcp_search", '2 of 40 MCP tools match "issue":\nmcp.github.a\nmcp.github.b')],
      toolCalls: {
        "0:p": { key: "0:p", id: "p", messageIndex: 0, name: "script", args: { code: CODE }, status: "done", result: "3", calls: [{ id: "p.1", name: "mcp__github__list_issues", args: '{"repo":"a/b"}', status: "done", mcp: { server: "github", tool: "list_issues" } }] },
        "2:q": { key: "2:q", id: "q", messageIndex: 2, name: "mcp_search", args: { query: "issue", server: "github" }, status: "done", result: '2 of 40 MCP tools match "issue":\nmcp.github.a\nmcp.github.b' },
      },
      streaming: null,
    });
    const script = items.find((i): i is Extract<TranscriptItem, { kind: "script" }> => i.kind === "script")!;
    expect(script.code).toBe(CODE);
    expect(script.call.subject).toBe('const issues = await mcp.github.list_issues({ repo: "a/b" });');
    expect(script.calls).toEqual([{ id: "p.1", name: "mcp__github__list_issues", mcp: { server: "github", tool: "list_issues" }, subject: '{"repo":"a/b"}', args: '{"repo":"a/b"}', status: "done" }]);
    const search = items.find((i) => i.kind === "tool")!;
    expect(search.kind === "tool" && search.call).toMatchObject({ subject: "«issue» · github", found: 2 });
    const limited = transcriptItems({ messages: [assistant([{ id: "q", name: "mcp_search", args: { query: "x", limit: 5 } }])], toolCalls: {}, streaming: null })[0]!;
    expect(limited.kind === "tool" && limited.call.details).toEqual([{ name: "limit", text: "5" }]);
  });

  test("a chip stopped while its script ran: the script is «прерван», not failed", () => {
    const items = transcriptItems(
      {
        messages: [
          { role: "user", text: "go", timestamp: 0, origin: { kind: "parent", parentId: "root" } },
          SCRIPT_CALL,
          result("p", "script", "Script failed (aborted): Script aborted", { isError: true }),
          { role: "assistant", text: "", thinking: "", toolCalls: [], error: { code: "aborted" }, timestamp: 3 },
        ],
        toolCalls: { "1:p": { key: "1:p", id: "p", messageIndex: 1, name: "script", args: { code: CODE }, status: "error", result: "Script failed (aborted): Script aborted" } },
        streaming: null,
      },
      { chip: true },
    );
    expect(items.find((i) => i.kind === "script")).toMatchObject({ call: { interrupted: true } });
    // Another failure of a script stays a failure.
    const failed = transcriptItems(
      {
        messages: [SCRIPT_CALL, result("p", "script", "Script failed (error): boom", { isError: true }), { role: "assistant", text: "", thinking: "", toolCalls: [], error: { code: "aborted" }, timestamp: 3 }],
        toolCalls: { "0:p": { key: "0:p", id: "p", messageIndex: 0, name: "script", args: { code: CODE }, status: "error", result: "Script failed (error): boom" } },
        streaming: null,
      },
      { chip: true },
    );
    expect(failed.find((i) => i.kind === "script")).not.toMatchObject({ call: { interrupted: true } });
  });

  test("the card of a script's call goes into the script's block, not after it", () => {
    const items: TranscriptItem[] = [
      { kind: "script", key: "0:p", call: { name: "script", subject: "x", status: "running", details: [], subjectArg: { name: "code", text: "x" } }, code: "x", calls: [] },
    ];
    const request = { ...MCP_REQUEST, toolCallId: "p.1", parentToolCallId: "p" };
    const out = withPermission(items, { status: "waiting", permissionRequest: request });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "script", permission: request });
    // No script block for it (an older transcript): the card ends the items.
    expect(withPermission([], { status: "waiting", permissionRequest: request })).toEqual([{ kind: "permission", key: "permission-r1", request }]);
  });
});

describe("transcript", () => {
  test("a direct MCP call: the server tag and the tool, arguments and result as other calls", async () => {
    const d = new FakeDaemon({
      sessions: [session()],
      messages: {
        s1: [
          assistant([{ id: "c1", name: "mcp__github__create_issue", args: { repo: "a/b", title: "x" }, mcp: { server: "github", tool: "create_issue" } }]),
          result("c1", "mcp__github__create_issue", "Created issue #7"),
        ],
      },
    });
    d.client.start();
    await mount(d);
    const row = screen.getByLabelText("MCP github: create_issue").closest("button")!;
    expect(row.textContent).toContain("github");
    expect(row.textContent).toContain("create_issue");
    expect(row.textContent).toContain('{"repo":"a/b","title":"x"}');
    fireEvent.click(row);
    expect(screen.getByText("Created issue #7")).toBeTruthy();
  });

  test("mcp_search and mcp_describe are compact rows", async () => {
    const d = new FakeDaemon({
      sessions: [session()],
      messages: {
        s1: [
          assistant([{ id: "q", name: "mcp_search", args: { query: "issue" } }]),
          result("q", "mcp_search", '3 of 40 MCP tools match "issue":\na\nb\nc'),
          assistant([{ id: "r", name: "mcp_describe", args: { tools: ["mcp.github.create_issue", "mcp.github.list_issues"] } }], 3),
          result("r", "mcp_describe", "```ts\n...\n```"),
          assistant([{ id: "z", name: "mcp_search", args: { query: "zzz" } }], 5),
          result("z", "mcp_search", 'No MCP tool matches "zzz". Try other words'),
        ],
      },
    });
    d.client.start();
    await mount(d);
    expect(screen.getByText("«issue»")).toBeTruthy();
    expect(screen.getByText("3 инструмента")).toBeTruthy();
    expect(screen.getByText("mcp.github.create_issue, mcp.github.list_issues")).toBeTruthy();
    expect(screen.getByText("ничего не найдено")).toBeTruthy();
  });

  test("a script after a reload: its calls from the result, a call opens its arguments and error; the head opens the code", async () => {
    const d = new FakeDaemon({ sessions: [session()], messages: { s1: [SCRIPT_CALL, SCRIPT_RESULT] } });
    d.client.start();
    await mount(d);
    const list = screen.getByRole("list", { name: "Вызовы скрипта" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByLabelText("MCP github: list_issues")).toBeTruthy();
    expect(within(rows[0]!).getByLabelText("Выполнено")).toBeTruthy();
    expect(within(rows[1]!).getByLabelText("Ошибка")).toBeTruthy();
    expect(rows[1]!.textContent).toContain("ENOENT: no such file README.md");
    expect(screen.getByText("2 вызова")).toBeTruthy();
    // Code is closed until the head is clicked.
    expect(document.body.textContent).not.toContain("return issues.length;");
    fireEvent.click(screen.getByText("script").closest("button")!);
    expect(document.body.textContent).toContain("return issues.length;");
    // The failed call opens its arguments and error.
    fireEvent.click(within(rows[1]!).getByRole("button"));
    expect(within(rows[1]!).getByText('"path": "README.md"')).toBeTruthy();
    expect(within(rows[1]!).getByText("ошибка")).toBeTruthy();
  });

  test("a script live: calls appear as they start and end", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: [SCRIPT_CALL] } });
    d.client.start();
    await mount(d);
    expect(screen.queryByRole("list", { name: "Вызовы скрипта" })).toBeNull();
    await d.push({ t: "toolStart", id: "s1", toolCallId: "p.1", name: "mcp__github__list_issues", args: { repo: "a/b" }, parentToolCallId: "p" });
    let list = screen.getByRole("list", { name: "Вызовы скрипта" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).queryByLabelText("Выполнено")).toBeNull();
    await d.push({ t: "toolEnd", id: "s1", toolCallId: "p.1", name: "mcp__github__list_issues", parentToolCallId: "p", ok: true });
    await d.push({ t: "toolStart", id: "s1", toolCallId: "p.2", name: "read", args: { path: "README.md" }, parentToolCallId: "p" });
    list = screen.getByRole("list", { name: "Вызовы скрипта" });
    const rows = within(list).getAllByRole("listitem");
    expect(within(rows[0]!).getByLabelText("Выполнено")).toBeTruthy();
    expect(rows[1]!.textContent).toContain("README.md");
    await d.push({ t: "toolEnd", id: "s1", toolCallId: "p.2", name: "read", parentToolCallId: "p", ok: false, error: "ENOENT" });
    expect(within(screen.getAllByRole("listitem")[1]!).getByLabelText("Ошибка")).toBeTruthy();
    await d.push({ t: "message", id: "s1", message: SCRIPT_RESULT });
    expect(screen.getByText("2 вызова")).toBeTruthy();
  });

  test("the card of a script's call stands in the script's block, in the call's place, and answers", async () => {
    const request: PermissionRequest = { ...MCP_REQUEST, toolCallId: "p.1", parentToolCallId: "p" };
    const waiting: SessionMeta = session({ status: "waiting", permissionMode: "ask", permissionRequest: request });
    const d = new FakeDaemon({ sessions: [waiting], messages: { s1: [SCRIPT_CALL] } });
    d.client.start();
    await mount(d);
    await d.push({ t: "toolStart", id: "s1", toolCallId: "p.1", name: "mcp__github__create_issue", args: request.args, parentToolCallId: "p" });
    const list = screen.getByRole("list", { name: "Вызовы скрипта" });
    const card = within(list).getByRole("group", { name: "Запрос разрешения: MCP github: create_issue" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(card.textContent).toContain('{"repo":"a/b","title":"Падает resume"}');
    fireEvent.click(within(card).getByRole("button", { name: "Всегда" }));
    expect(d.of("permissionReply")).toMatchObject([{ id: "s1", requestId: "r1", decision: "always" }]);
  });
});

describe("MCP permission card", () => {
  test("server and tool instead of the mcp__ name, the arguments, «Всегда» on the tool", () => {
    const onReply = vi.fn();
    render(wrap(<PermissionCard request={MCP_REQUEST} onReply={onReply} />));
    const card = screen.getByRole("group", { name: "Запрос разрешения: MCP github: create_issue" });
    expect(within(card).queryByText("mcp__github__create_issue")).toBeNull();
    expect(within(card).getByText("github")).toBeTruthy();
    expect(within(card).getByText("create_issue")).toBeTruthy();
    expect(within(card).getByText('{"repo":"a/b","title":"Падает resume"}')).toBeTruthy();
    // One line of JSON: nothing hidden, ↵ allows it.
    expect(card.hasAttribute("data-permission-hidden")).toBe(false);
    const always = screen.getByRole("button", { name: "Всегда" });
    expect(always.title).toBe("Без вопросов во всех сессиях проекта: инструмент create_issue сервера github");
    fireEvent.click(always);
    expect(onReply).toHaveBeenCalledWith("always");
  });

  test("english texts, and the sidebar recap names the tool", () => {
    render(wrap(<PermissionCard request={MCP_REQUEST} />, en));
    expect(screen.getByRole("button", { name: "Always" }).title).toBe("Without asking in every session of the project: the create_issue tool of github");
    expect(waitingRecap(ru.t, MCP_REQUEST)).toBe("Ждёт разрешения: github · create_issue");
  });
});

// REL-220 (review of CHIP-217/218): a subagent is named in its permission card (normal and dangerous), its report reads
// as a subagent's, not a chip's, and the user can stop running subagents after the parent's turn ended without losing
// the composer for new messages.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { PermissionRequest, SessionMeta, SubagentInfo } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { TaskReport } from "@/features/chips/TranscriptParts";
import { createI18n } from "@/i18n";
import { PermissionCard } from "./PermissionCard";
import type { AgentApi } from "../../../../shared/api";

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

const ui = (node: React.ReactNode, lang: "ru" | "en" = "ru") => <I18nextProvider i18n={createI18n(lang)}>{node}</I18nextProvider>;
const request = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
  id: "r1",
  toolCallId: "c1",
  tool: "bash",
  args: { command: "npm test" },
  dangerous: false,
  reasons: [],
  project: "/p",
  at: 0,
  ...over,
});

test("a subagent's normal and dangerous cards name it; the session's own card does not", () => {
  const { unmount } = render(ui(<PermissionCard request={request({ subagent: { id: "s1", name: "Шмыг" } })} />));
  expect(screen.getByText("Субагент «Шмыг»")).toBeTruthy();
  expect(screen.getByRole("group").getAttribute("aria-label")).toBe("Запрос разрешения: bash · Субагент «Шмыг»");
  unmount();
  render(ui(<PermissionCard request={request({ dangerous: true, reasons: [{ code: "denylist", params: { pattern: "rm -rf" } }], args: { command: "rm -rf /" }, subagent: { id: "s1", name: "Шмыг" } })} />));
  expect(screen.getByText("Субагент «Шмыг»")).toBeTruthy();
  expect(screen.getByRole("group").getAttribute("aria-label")).toBe("Опасная команда · Субагент «Шмыг»");
  cleanup();
  render(ui(<PermissionCard request={request()} />));
  expect(document.querySelector("[data-permission-subagent]")).toBeNull();
});

test("a subagent's report reads «От субагента», not «От чипа», and is no link", () => {
  const report = { kind: "taskReport" as const, taskId: "s1", title: "Шмыг", status: "done" as const, branch: null, recap: "all good", subagent: true as const };
  render(ui(<TaskReport report={report} at={0} source={{ kind: "chip", sessionId: "s1", title: "Шмыг", subagent: true }} />));
  expect(screen.getByText("От субагента «Шмыг»")).toBeTruthy();
  expect(screen.queryByText(/От чипа/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  // Without a source (an older message) it is still a subagent's.
  render(ui(<TaskReport report={report} at={0} />, "en"));
  expect(screen.getByText("From subagent “Шмыг”")).toBeTruthy();
});

const sub = (id: string, name: string, status: SubagentInfo["status"]): SubagentInfo => ({ id, name, status, startedAt: 1 });

async function mount(meta: SessionMeta) {
  const d = new FakeDaemon({ sessions: [meta] });
  useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
  render(
    ui(
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>,
    ),
  );
  await settle();
  await act(async () => openSession(meta.id));
  return d;
}

test("after the parent's turn: an empty composer stops its subagents; typed text still sends", async () => {
  const d = await mount(session({ status: "done", subagents: [sub("a1", "Пыхтелка", "running"), sub("a2", "Шмыг", "queued")] }));
  fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
  expect(d.of("abort")).toHaveLength(1);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "next" } });
  const send = screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  fireEvent.click(send);
  expect(d.of("prompt")).toHaveLength(1);
  // None left: no stop.
  await d.push({ t: "session", session: session({ status: "done", subagents: [sub("a1", "Пыхтелка", "done"), sub("a2", "Шмыг", "interrupted")] }) });
  expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();
});

test("while a subagent's card waits after the parent's turn: typed text sends; an empty composer stops", async () => {
  const ask: PermissionRequest = request({ subagent: { id: "a1", name: "Пыхтелка" } });
  const d = await mount(session({ status: "waiting", permissionRequest: ask, subagents: [sub("a1", "Пыхтелка", "running")] }));
  expect(screen.getByRole("button", { name: "Остановить" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "next" } });
  fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
  expect(d.of("prompt")).toHaveLength(1);
  expect(d.of("abort")).toHaveLength(0);
});

test("the row menu's «Остановить» is active while subagents of a done session work", async () => {
  const d = await mount(session({ title: "Родитель", status: "done", subagents: [sub("a1", "Пыхтелка", "running")] }));
  fireEvent.click(screen.getByRole("button", { name: "Действия с сессией «Родитель»" }));
  const stop = screen.getByRole("menuitem", { name: /Остановить/ }) as HTMLButtonElement;
  expect(stop.disabled).toBe(false);
  fireEvent.click(stop);
  expect(d.of("abort")).toHaveLength(1);
});

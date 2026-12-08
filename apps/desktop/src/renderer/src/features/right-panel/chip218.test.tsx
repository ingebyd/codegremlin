// CHIP-218: «Субагенты» in «Среда»: one row per running subagent (the running mark, the name, «работает»), no block
// without a running one, a finished or interrupted one leaves, folding keeps the count, no sidebar row for any.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { SessionMeta, SubagentInfo } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "./panelStore";
import { createI18n } from "@/i18n";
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
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mount(meta: SessionMeta, lang: "ru" | "en" = "ru") {
  const d = new FakeDaemon({ sessions: [meta] });
  useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession(meta.id));
  return { d, panel: within(screen.getByRole("tabpanel")) };
}

const norm = (s: string | null) => (s ?? "").replace(/\s/g, " ");
const rowsOf = (block: HTMLElement) => [...block.querySelectorAll<HTMLElement>("[data-subagent]")].map((li) => norm(li.textContent));
const blockOf = (head: HTMLElement) => head.closest("section") as HTMLElement;
const sub = (id: string, name: string, status: SubagentInfo["status"]): SubagentInfo => ({
  id,
  name,
  status,
  startedAt: 1,
  ...(status === "running" || status === "queued" ? {} : { endedAt: 2 }),
});

test("no block without subagents, nor with only finished, failed, interrupted or queued ones", async () => {
  const { d, panel } = await mount(session());
  expect(panel.queryByRole("button", { name: /Субагенты/ })).toBeNull();
  await d.push({
    t: "session",
    session: session({ subagents: [sub("a1", "Пыхтелка", "done"), sub("a2", "Шмыг", "interrupted"), sub("a3", "Бряк", "error"), sub("a4", "Хрум", "queued")] }),
  });
  expect(panel.queryByRole("button", { name: /Субагенты/ })).toBeNull();
  expect(document.querySelector("[data-subagent]")).toBeNull();
});

test("a row per running subagent with its name and «работает»; a finished or interrupted one leaves, the last takes the block", async () => {
  const { d, panel } = await mount(
    session({ status: "running", subagents: [sub("a1", "Пыхтелка", "running"), sub("a2", "Шмыг", "done"), sub("a3", "Бряк", "running")] }),
  );
  const head = panel.getByRole("button", { name: /Субагенты/, expanded: true });
  expect(norm(head.textContent)).toBe("Субагенты2");
  expect(rowsOf(blockOf(head))).toEqual(["Пыхтелкаработает", "Брякработает"]);
  // The running mark of the design system in each row.
  expect(blockOf(head).querySelectorAll('[data-status="running"]')).toHaveLength(2);

  await d.push({ t: "session", session: session({ status: "running", subagents: [sub("a1", "Пыхтелка", "done"), sub("a2", "Шмыг", "done"), sub("a3", "Бряк", "running")] }) });
  expect(rowsOf(blockOf(panel.getByRole("button", { name: /Субагенты/ })))).toEqual(["Брякработает"]);

  await d.push({ t: "session", session: session({ subagents: [sub("a1", "Пыхтелка", "done"), sub("a2", "Шмыг", "done"), sub("a3", "Бряк", "interrupted")] }) });
  expect(panel.queryByRole("button", { name: /Субагенты/ })).toBeNull();
});

test("folding keeps the count and is remembered; English strings", async () => {
  const { panel } = await mount(session({ status: "running", subagents: [sub("a1", "Пыхтелка", "running")] }), "en");
  const head = panel.getByRole("button", { name: /Subagents/, expanded: true });
  expect(rowsOf(blockOf(head))).toEqual(["Пыхтелкаworking"]);
  fireEvent.click(head);
  const folded = panel.getByRole("button", { name: /Subagents/, expanded: false });
  expect(norm(folded.textContent)).toBe("Subagents1");
  expect(rowsOf(blockOf(folded))).toEqual([]);
  expect(usePanelStore.getState().collapsed).toContain("subagents");
});

test("subagents get no sidebar row: the tree holds the session alone", async () => {
  await mount(session({ status: "running", subagents: [sub("a1", "Пыхтелка", "running"), sub("a2", "Шмыг", "running")] }));
  const rows = [...document.querySelectorAll<HTMLElement>("[data-session-id]")].map((r) => r.dataset.sessionId);
  expect(rows).toEqual(["s1"]);
  expect(screen.getAllByText("Пыхтелка")).toHaveLength(1);
  expect(screen.getByText("Пыхтелка").closest("[data-session-id]")).toBeNull();
});

// TOOL-173: «Группы инструментов» in «Среда»: the session's enabled groups with their cost in tokens (from
// `context.groups`), the names alone when the daemon did not measure them, folding, no block without groups.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ContextUsage, SessionMeta } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "./panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";

const CONTEXT: ContextUsage = {
  window: 32_768,
  tokens: 9_000,
  threshold: 80,
  autoCompactAt: 26_000,
  categories: { messages: 4_000, toolOutput: 1_000, tools: 2_500, mcpTools: 0, systemPrompt: 1_500, buffer: 6_000, free: 17_768 },
};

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
const rowsOf = (block: HTMLElement) => [...block.querySelectorAll<HTMLElement>("[data-group]")].map((li) => norm(li.textContent));
const blockOf = (head: HTMLElement) => head.closest("section") as HTMLElement;

test("the groups on in the session with their tokens and the total in the head; folding keeps the total", async () => {
  const { panel } = await mount(
    session({
      toolGroups: ["drawing", "dev_server"],
      context: { ...CONTEXT, groups: [{ name: "drawing", tokens: 1_200 }, { name: "dev_server", tokens: 850 }] },
    }),
  );
  const head = panel.getByRole("button", { name: /Группы инструментов/, expanded: true });
  expect(norm(head.textContent)).toBe("Группы инструментов2,1 тыс.");
  expect(rowsOf(blockOf(head))).toEqual(["Рисование1,2 тыс.", "Дев-сервер850"]);
  fireEvent.click(head);
  const folded = panel.getByRole("button", { name: /Группы инструментов/, expanded: false });
  expect(rowsOf(blockOf(folded))).toEqual([]);
  expect(usePanelStore.getState().collapsed).toContain("toolGroups");
});

test("without a measurement yet: the names of `toolGroups` alone, no total; English names", async () => {
  const { panel } = await mount(session({ toolGroups: ["browser", "tasks", "memory"] }), "en");
  const head = panel.getByRole("button", { name: /Tool groups/ });
  expect(norm(head.textContent)).toBe("Tool groups");
  expect(rowsOf(blockOf(head))).toEqual(["Browser", "Chips", "Memory"]);
});

test("a measurement with no groups wins over `toolGroups`: web that is on but switched off in the settings is not shown", async () => {
  const { panel } = await mount(session({ toolGroups: ["web"], context: CONTEXT }));
  expect(panel.queryByRole("button", { name: /Группы инструментов/ })).toBeNull();
});

test("no block without groups, and it shows once the daemon turns one on", async () => {
  const { d, panel } = await mount(session({ context: CONTEXT }));
  expect(panel.queryByRole("button", { name: /Группы инструментов/ })).toBeNull();
  await d.push({ t: "session", session: session({ toolGroups: ["web"], context: { ...CONTEXT, groups: [{ name: "web", tokens: 640 }] } }) });
  await settle();
  const head = within(screen.getByRole("tabpanel")).getByRole("button", { name: /Группы инструментов/ });
  expect(rowsOf(blockOf(head))).toEqual(["Веб640"]);
});

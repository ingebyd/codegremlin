// PANEL-090: the «Контекст» block of «Среда» (DESIGN-SPEC 8.1): the fill, the bar, the legend, «До
// автосжатия», «Сжать сессию» on the session menu's path, folding with the percent, updates from the daemon,
// no block without data.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ContextUsage } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "./panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi, UiPrefs } from "../../../../shared/api";

const CONTEXT: ContextUsage = {
  window: 1_000_000,
  tokens: 545_800,
  threshold: 80,
  autoCompactAt: 800_000,
  categories: { messages: 400_000, toolOutput: 100_000, tools: 20_000, mcpTools: 0, systemPrompt: 25_800, buffer: 200_000, free: 254_200 },
};

let saved: UiPrefs[];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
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
});
afterEach(() => {
  cleanup();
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
  await d.push({ t: "compactionSettings", settings: { threshold: 80, method: "summary" } });
  await act(async () => openSession("s1"));
  return within(screen.getByRole("tabpanel"));
}

const norm = (s: string | null) => (s ?? "").replace(/\s/g, " ");

test("the block: used share, X / Y, the bar by category, the legend with values and percents, until auto-compaction", async () => {
  const panel = await mount(new FakeDaemon({ sessions: [session({ context: CONTEXT })] }));
  expect(panel.getByRole("button", { name: "Контекст", expanded: true })).toBeTruthy();
  expect(norm(panel.getByText(/^Использовано/).textContent)).toBe("Использовано 55 %");
  expect(norm(panel.getByText(/ \/ /).textContent)).toBe("545,8 тыс. / 1 млн");
  const bar = panel.getByRole("img", { name: /Использовано/ });
  const segments = [...bar.children] as HTMLElement[];
  // Free space is the track; a category with nothing has no segment.
  expect(segments.map((x) => x.dataset.category)).toEqual(["messages", "toolOutput", "tools", "systemPrompt", "buffer"]);
  expect(segments[0]!.style.width).toBe("40%");
  const rows = panel.getAllByRole("listitem").map((li) => norm(li.textContent));
  // MCP tools only for a session that has them.
  expect(rows).toEqual([
    "Сообщения400 тыс.40 %",
    "Вывод инструментов100 тыс.10 %",
    "Описания инструментов20 тыс.2 %",
    "Системный промпт25,8 тыс.2,6 %",
    "Буфер автосжатия200 тыс.20 %",
    "Свободно254,2 тыс.25,4 %",
  ]);
  expect(norm(panel.getByText(/^До автосжатия/).textContent)).toBe("До автосжатия 254,2 тыс.");
});

test("«Сжать сессию» sends compact; inactive while the session compacts", async () => {
  const d = new FakeDaemon({ sessions: [session({ context: CONTEXT })] });
  const panel = await mount(d);
  const button = panel.getByRole("button", { name: "Сжать сессию" }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(d.of("compact")).toMatchObject([{ t: "compact", id: "s1" }]);
  await d.push({ t: "session", session: session({ context: CONTEXT, compacting: { trigger: "manual", method: "summary", startedAt: 1 } }) });
  expect((panel.getByRole("button", { name: "Сжать сессию" }) as HTMLButtonElement).disabled).toBe(true);
});

test("folded: the percent on the right, remembered; a contextUsage event updates it", async () => {
  const d = new FakeDaemon({ sessions: [session({ context: CONTEXT })] });
  const panel = await mount(d);
  fireEvent.click(panel.getByRole("button", { name: "Контекст", expanded: true }));
  expect(saved.at(-1)?.rightPanel?.collapsed).toEqual(["context"]);
  const head = panel.getByRole("button", { name: /Контекст/, expanded: false });
  expect(norm(head.textContent)).toBe("Контекст55 %");
  expect(panel.queryByText(/^Использовано/)).toBeNull();
  await d.push({ t: "contextUsage", id: "s1", context: { ...CONTEXT, tokens: 900_000, categories: { ...CONTEXT.categories, messages: 754_200, buffer: 100_000, free: 0 } } });
  expect(norm(panel.getByRole("button", { name: /Контекст/, expanded: false }).textContent)).toBe("Контекст90 %");
});

test("MCP tools in the legend when the session has them; English numbers", async () => {
  const context = { ...CONTEXT, categories: { ...CONTEXT.categories, mcpTools: 5000, free: 249_200 } };
  const panel = await mount(new FakeDaemon({ sessions: [session({ context })] }), "en");
  expect(panel.getByText("MCP tool definitions")).toBeTruthy();
  expect(panel.getByText("545.8K / 1M")).toBeTruthy();
  expect(norm(panel.getByText(/until auto-compaction/).textContent)).toBe("254.2K until auto-compaction");
});

test("no data (an older daemon): no block", async () => {
  const panel = await mount(new FakeDaemon({ sessions: [session()], protocolVersion: 6 }));
  expect(panel.getByText("Этот компьютер")).toBeTruthy();
  expect(panel.queryByRole("button", { name: "Контекст" })).toBeNull();
});

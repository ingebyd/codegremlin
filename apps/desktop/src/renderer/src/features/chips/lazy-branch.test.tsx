// CHIP-112 in the window: a root worktree session without its branch yet shows none (header, «Среда», the menu's
// «Копировать ветку», the delete dialog, «Ветки пока нет» in «Изменения»), and the branch once the daemon makes it.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { SessionChanges } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useChangesStore } from "@/features/changes/store";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";

const WT = "/Users/me/.code-gremlin/worktrees/coding-agent/s1";

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
  useSidebarStore.setState({ deletingId: null, menu: null, renamingId: null });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => cleanup());

const lazy = session({ isolation: "worktree", branch: null, worktree: WT, cwd: WT, base: { branch: "main", commit: "abc" } });

async function mount(d: FakeDaemon) {
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
}

const CHANGES: SessionChanges = { root: WT, branch: null, base: "abc", baseLabel: "main", files: [], added: 0, deleted: 0 };

test("no branch yet: none in the header, «Среда», the menu or the delete dialog; «Ветки пока нет» in «Изменения»", async () => {
  const d = new FakeDaemon({ sessions: [lazy] });
  await mount(d);
  expect(screen.queryByText(/agent\//)).toBeNull();
  const req = d.of("changes").at(-1)!;
  await d.push({ t: "changes", reqId: req.reqId, id: "s1", changes: CHANGES });
  await settle();
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  // In the summary, which is in the panel's header (POLISH-167).
  expect(within(document.querySelector<HTMLElement>("[data-changes-summary]")!).getByText("Ветки пока нет")).toBeTruthy();

  act(() => useSidebarStore.setState({ menu: { sessionId: "s1", anchor: { kind: "pointer", x: 10, y: 10 } } }));
  await settle();
  const copy = screen.getByRole("menuitem", { name: "Копировать ветку" });
  expect(copy.getAttribute("aria-disabled") === "true" || (copy as HTMLButtonElement).disabled).toBe(true);
  act(() => useSidebarStore.setState({ menu: null }));

  act(() => useSidebarStore.setState({ deletingId: "s1" }));
  await settle();
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("checkbox", { name: /Удалить worktree/ })).toBeTruthy();
  expect(within(dialog).queryByRole("checkbox", { name: /Удалить ветку/ })).toBeNull();
});

test("the branch the daemon makes with the first change shows up in the header and «Среда»", async () => {
  const d = new FakeDaemon({ sessions: [lazy] });
  await mount(d);
  expect(screen.queryByText("agent/fix-parser")).toBeNull();
  await d.push({ t: "session", session: { ...lazy, branch: "agent/fix-parser" } });
  await settle();
  // The header's pill and the branch line of «Среда».
  expect(screen.getAllByText("agent/fix-parser").length).toBeGreaterThanOrEqual(2);
});

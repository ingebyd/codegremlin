// CHAT-101: the files one turn changed (DESIGN-SPEC 5.5 element 05): the block at the turn's end («N файлов +A −D»,
// each file with its folder muted and +/-), after the turn summary; a click on a file opens the «Изменения» tab on
// it; no block for a turn that changed nothing; the live event reaches the open transcript.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ChatMessage, ClientMessage, ServerMessage, SessionChanges, TurnChanges } from "@code-gremlin/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useChangesStore } from "@/features/changes/store";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";
import { TurnChangesBlock } from "./TurnChangesBlock";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const ROOT = "/Users/me/dev/Code-Gremlin";

const TURN: TurnChanges = {
  files: [
    { path: "README.md", status: "added", added: 2, deleted: 0 },
    { path: "packages/daemon/src/handlers.ts", status: "modified", added: 12, deleted: 3 },
    { path: "old.txt", status: "deleted", added: 0, deleted: 4 },
  ],
  added: 14,
  deleted: 7,
};

const CHANGES: SessionChanges = {
  root: ROOT,
  branch: "agent/daemon-protocol",
  base: "abc",
  baseLabel: "main",
  files: [
    { path: "README.md", status: "added", added: 2, deleted: 0 },
    { path: "old.txt", status: "deleted", added: 0, deleted: 4 },
    { path: "packages/daemon/src/handlers.ts", status: "modified", added: 12, deleted: 3 },
  ],
  added: 14,
  deleted: 7,
};

const summaryCall = { id: "t1", name: "turn_summary", args: { changed: "Обработчик готов." } };
/** A turn that ended with a summary; `changes` on its last reply. */
const turn = (changes?: TurnChanges): ChatMessage[] => [
  { role: "user", text: "сделай", timestamp: 1 },
  { role: "assistant", text: "Готово.", thinking: "", toolCalls: [summaryCall], timestamp: 2 },
  { role: "toolResult", toolCallId: "t1", toolName: "turn_summary", text: "ok", isError: false, timestamp: 3, summary: { changed: "Обработчик готов." } },
  { role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 4, ...(changes ? { turnChanges: changes } : {}) },
];

const ru = createI18n("ru");
const block = () => document.querySelector<HTMLElement>("[role='group'][aria-label='Изменения хода']");

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    openFile: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [] });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mount(d: FakeDaemon) {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
}

async function answerChanges(d: FakeDaemon, changes: SessionChanges) {
  const sent = d.of("changes" as ClientMessage["t"]).at(-1) as { reqId?: string } | undefined;
  if (!sent?.reqId) throw new Error("no changes sent");
  await d.push({ t: "changes", reqId: sent.reqId, id: "s1", changes } as ServerMessage);
  await settle();
}

describe("TurnChangesBlock", () => {
  test("«3 файла +14 −7», each file with its folder muted and +/-, no zero counts; plain text without the tab", () => {
    render(
      <I18nextProvider i18n={ru}>
        <TurnChangesBlock changes={TURN} />
      </I18nextProvider>,
    );
    const b = block()!;
    expect(within(b).getByText("3 файла")).toBeTruthy();
    expect(within(b).getByText("+14")).toBeTruthy();
    expect(within(b).getByText("−7")).toBeTruthy();
    const dir = within(b).getByText("packages/daemon/src/");
    expect(dir.className).toContain("dir");
    expect(within(b).getByText("handlers.ts").className).toContain("name");
    const readme = within(b).getByText("README.md").closest("span[title]")!;
    expect(readme.textContent).toBe("README.md+2");
    expect(within(b).getByText("old.txt").closest("span[title]")!.textContent).toBe("old.txt−4");
    expect(within(b).queryAllByRole("button")).toHaveLength(0);
  });

  test("English texts", () => {
    render(
      <I18nextProvider i18n={createI18n("en")}>
        <TurnChangesBlock changes={{ files: [TURN.files[0]!], added: 2, deleted: 0 }} />
      </I18nextProvider>,
    );
    expect(document.querySelector("[aria-label='Changes of the turn']")!.textContent).toContain("1 file");
  });
});

describe("connected", () => {
  test("the block ends the turn after its summary; with the panel closed, a click on a file opens «Изменения» on it", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "done", isolation: "worktree", branch: "agent/daemon-protocol", worktree: ROOT })], messages: { s1: turn(TURN) } });
    await mount(d);
    // The panel is closed: the chat header's tabs load the changes all the same (POLISH-168: the «Изменения» icon shows
    // where there are some), not answered yet; the files can still be clicked.
    expect(d.of("changes" as ClientMessage["t"])).toHaveLength(1);
    const b = block()!;
    const summary = document.querySelector<HTMLElement>("section[aria-label='Итог хода']")!;
    expect(summary.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(b).getByRole("button", { name: /handlers\.ts/ }));
    await settle();
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "changes" });
    // The open panel loads the changes; the tab shows them.
    await answerChanges(d, CHANGES);
    // The tab shows the file folded open (it is not the first one).
    const row = document.querySelector<HTMLElement>("section[data-path='packages/daemon/src/handlers.ts']")!;
    expect(row.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector("section[data-path='old.txt'] button")!.getAttribute("aria-expanded")).toBe("false");
    expect(d.of("changes.diff" as ClientMessage["t"]).some((m) => (m as { path?: string }).path === "packages/daemon/src/handlers.ts")).toBe(true);

    expect(screen.queryByText(/сейчас не отличается от базы/)).toBeNull();
    // A file the session's changes no longer have: the tab says so.
    act(() => {
      const entry = useChangesStore.getState().bySession.s1!;
      useChangesStore.setState({ bySession: { s1: { ...entry, changes: { ...CHANGES, files: CHANGES.files.filter((f) => f.path !== "README.md") } } } });
    });
    fireEvent.click(within(b).getByRole("button", { name: /README\.md/ }));
    await settle();
    expect(screen.getByText("README.md сейчас не отличается от базы: изменения уже в коммите или отменены")).toBeTruthy();

    // «Дифф» opens the tab as it is.
    usePanelStore.setState({ open: false, tab: "env" });
    fireEvent.click(within(b).getByRole("button", { name: "Дифф" }));
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "changes" });
  });

  test("a turn that changed nothing has no block", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "done", isolation: "worktree", branch: "agent/daemon-protocol", worktree: ROOT })], messages: { s1: turn() } });
    await mount(d);
    expect(screen.getByText("Обработчик готов.")).toBeTruthy();
    expect(block()).toBeNull();
  });

  test("the daemon's event puts the block on the turn's last reply", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "done", isolation: "worktree", branch: "agent/daemon-protocol", worktree: ROOT })], messages: { s1: turn() } });
    await mount(d);
    expect(block()).toBeNull();
    await d.push({ t: "turnChanges", id: "s1", timestamp: 4, changes: TURN } as ServerMessage);
    await settle();
    expect(within(block()!).getByText("3 файла")).toBeTruthy();
  });
});

// PANEL-093 in the window: the «Изменения» block of «Среда», the «Изменения» tab with its files folding open to
// their diff, «Отменить всё» behind a dialog, «Коммит» with the suggested message, a click on a line opening the
// file; no block or tab for a session without a folder or outside git; a new load after every turn.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ClientMessage, FileDiff, ServerMessage, SessionChanges } from "@code-gremlin/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";
import { useChangesStore } from "./store";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const ROOT = "/Users/me/dev/Code-Gremlin";

let openFile: ReturnType<typeof vi.fn>;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  openFile = vi.fn();
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    openFile,
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

const CHANGES: SessionChanges = {
  root: ROOT,
  branch: "agent/daemon-protocol",
  base: "abc",
  baseLabel: "main",
  files: [
    { path: "packages/daemon/src/handlers.ts", status: "modified", added: 3, deleted: 1 },
    { path: "README.md", status: "added", added: 2, deleted: 0 },
  ],
  added: 5,
  deleted: 1,
};

const DIFF: FileDiff = {
  path: "packages/daemon/src/handlers.ts",
  hunks: [
    {
      header: "@@ -18,3 +18,5 @@ export function registerHandlers(",
      lines: [
        { kind: "context", old: 18, new: 18, text: "  switch (msg.type) {" },
        { kind: "del", old: 19, text: '    case "session.resume":' },
        { kind: "add", new: 19, text: '    case "session.resume": {' },
        { kind: "add", new: 20, text: "      return ctx;" },
        { kind: "add", new: 21, text: "    }" },
      ],
    },
  ],
};

async function mount(d: FakeDaemon, id = "s1") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession(id));
  await settle();
}

/** The last request of type `t` (its reqId), answered with `reply`. */
async function answer<T extends ClientMessage["t"]>(d: FakeDaemon, t: T, reply: (reqId: string) => ServerMessage) {
  const sent = d.of(t).at(-1) as { reqId?: string } | undefined;
  if (!sent?.reqId) throw new Error(`no ${t} sent`);
  await d.push(reply(sent.reqId));
  await settle();
}

/** The tab's summary in the right panel's header (POLISH-167). */
function summary(): HTMLElement {
  const el = document.querySelector<HTMLElement>("[data-changes-summary]");
  if (!el) throw new Error("no changes summary");
  return el;
}

const changesReply = (changes: SessionChanges) => (reqId: string): ServerMessage => ({ t: "changes", reqId, id: "s1", changes });

test("the block in «Среда»: «2 файла +5 −1» and «Коммит»; it folds with a summary", async () => {
  const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/daemon-protocol", worktree: ROOT })] });
  await mount(d);
  expect(d.of("changes")).toHaveLength(1);
  await answer(d, "changes", changesReply(CHANGES));
  const block = screen.getByRole("button", { name: "Изменения", expanded: true }).closest("section")!;
  expect(within(block).getByText("2 файла")).toBeTruthy();
  expect(within(block).getByText("+5")).toBeTruthy();
  expect(within(block).getByText("−1")).toBeTruthy();
  expect(within(block).getByRole("button", { name: "Коммит" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Изменения", expanded: true }));
  expect(screen.getByRole("button", { name: /Изменения/, expanded: false }).textContent).toContain("2 · +5 −1");
});

test("the tab: summary with the branch, files fold, the open one shows its unified diff; a line opens the file", async () => {
  const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/daemon-protocol", worktree: ROOT })] });
  await mount(d);
  await answer(d, "changes", changesReply(CHANGES));
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  expect(screen.getByRole("tab", { name: "Изменения" }).getAttribute("aria-selected")).toBe("true");
  // The summary is in the panel's header (POLISH-167), not in the tab's body.
  expect(within(summary()).getByText("agent/daemon-protocol")).toBeTruthy();
  expect(within(screen.getByRole("tabpanel")).queryByText("agent/daemon-protocol")).toBeNull();
  expect(screen.getByText("Изменения worktree относительно main. Клик по строке открывает файл в редакторе")).toBeTruthy();
  // The folder muted, the name apart; the first file is open and asks for its diff.
  expect(screen.getByText("packages/daemon/src/")).toBeTruthy();
  expect(screen.getByText("handlers.ts")).toBeTruthy();
  expect(d.of("changes.diff").map((m) => m.path)).toEqual(["packages/daemon/src/handlers.ts"]);
  await answer(d, "changes.diff", (reqId) => ({ t: "fileDiff", reqId, id: "s1", diff: DIFF }));
  const table = screen.getByRole("table", { name: "packages/daemon/src/handlers.ts" });
  expect(within(table).getByText("@@ -18,3 +18,5 @@ export function registerHandlers(")).toBeTruthy();
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["context", "del", "add", "add", "add"]);
  expect([...rows[1]!.children].map((c) => c.textContent)).toEqual(["19", "", "-", '    case "session.resume":']);
  expect([...rows[2]!.children].map((c) => c.textContent)).toEqual(["", "19", "+", '    case "session.resume": {']);
  fireEvent.click(rows[2]!);
  expect(openFile).toHaveBeenCalledWith(`${ROOT}/packages/daemon/src/handlers.ts`);

  // Folding: the first closes, the second opens and asks for its own diff.
  fireEvent.click(screen.getByRole("button", { name: /handlers\.ts/, expanded: true }));
  expect(screen.queryByRole("table")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /README\.md/, expanded: false }));
  await settle();
  expect(d.of("changes.diff").at(-1)!.path).toBe("README.md");
  await answer(d, "changes.diff", (reqId) => ({ t: "fileDiff", reqId, id: "s1", diff: { path: "README.md", hunks: [], binary: true } }));
  expect(screen.getByText("Бинарный файл: содержимое не показывается")).toBeTruthy();
});

test("«Отменить всё» asks first: «Отмена» sends nothing, the confirmation sends changes.revert", async () => {
  const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
  await mount(d);
  await answer(d, "changes", changesReply(CHANGES));
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Отменить всё" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Отменить все изменения?")).toBeTruthy();
  expect(within(dialog).getByText(/Файлы worktree вернутся к main/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(d.of("changes.revert")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Отменить всё" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Отменить всё" }));
  await settle();
  expect(d.of("changes.revert")).toHaveLength(1);
  // With the checkout the user saw: the daemon refuses if it moved since.
  expect(d.of("changes.revert")[0]!.shown).toEqual({ base: "abc", branch: "agent/daemon-protocol" });
  await answer(d, "changes.revert", changesReply({ ...CHANGES, files: [], added: 0, deleted: 0 }));
  expect(screen.getAllByText("Нет изменений").length).toBeGreaterThan(0);
});

test("«Коммит» of the block opens the tab with the field: the suggested message, edited, then committed", async () => {
  const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
  await mount(d);
  await answer(d, "changes", changesReply(CHANGES));
  fireEvent.click(screen.getByRole("button", { name: "Коммит" }));
  await settle();
  expect(usePanelStore.getState().tab).toBe("changes");
  const field = screen.getByRole("textbox", { name: "Сообщение коммита" }) as HTMLTextAreaElement;
  expect(field.placeholder).toBe("Модель пишет сообщение…");
  expect(d.of("changes.suggestMessage")).toHaveLength(1);
  await answer(d, "changes.suggestMessage", (reqId) => ({ t: "commitMessage", reqId, id: "s1", message: "Resume sessions in handlers" }));
  expect(field.value).toBe("Resume sessions in handlers");
  fireEvent.change(field, { target: { value: "Resume sessions" } });
  fireEvent.click(screen.getByRole("button", { name: "Закоммитить" }));
  await settle();
  expect(d.of("changes.commit").map((m) => m.message)).toEqual(["Resume sessions"]);
  await answer(d, "changes.commit", (reqId) => ({ t: "error", reqId, code: "nothing_to_commit" }));
  expect(screen.getByRole("alert").textContent).toBe("Нечего коммитить");
  fireEvent.click(screen.getByRole("button", { name: "Закоммитить" }));
  await settle();
  await answer(d, "changes.commit", (reqId) => ({ t: "committed", reqId, id: "s1", commit: "f".repeat(40), changes: CHANGES }));
  expect(screen.queryByRole("textbox", { name: "Сообщение коммита" })).toBeNull();
});

test("the tab loads the changes again each time it opens and when the window comes back (edits in the terminal)", async () => {
  const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
  await mount(d);
  await answer(d, "changes", changesReply({ ...CHANGES, files: [], added: 0, deleted: 0, uncommitted: false }));
  const before = d.of("changes").length;
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  expect(d.of("changes").length).toBe(before + 1);
  await answer(d, "changes", changesReply(CHANGES));
  expect(screen.getByText("handlers.ts")).toBeTruthy();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(d.of("changes").length).toBe(before + 2);
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  expect(d.of("changes").length).toBe(before + 3);
});

test("«Коммит» follows changes against HEAD: off with only committed work, on for a pending change the base does not see", async () => {
  const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
  await mount(d);
  // Everything committed: the files against the base are there, nothing to commit.
  await answer(d, "changes", changesReply({ ...CHANGES, uncommitted: false }));
  const block = screen.getByRole("button", { name: "Изменения", expanded: true }).closest("section")!;
  expect((within(block).getByRole("button", { name: "Коммит" }) as HTMLButtonElement).disabled).toBe(true);
  // A committed file deleted again: no file against the base, a deletion to commit.
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  await answer(d, "changes", changesReply({ ...CHANGES, files: [], added: 0, deleted: 0, uncommitted: true }));
  const panel = within(summary());
  expect((panel.getByRole("button", { name: "Коммит" }) as HTMLButtonElement).disabled).toBe(false);
  // The session's commit undone by a deletion still differs from the base's history: «Отменить всё» is there.
  expect((panel.getByRole("button", { name: "Отменить всё" }) as HTMLButtonElement).disabled).toBe(false);
  // The commit field keeps its ↵ and esc (never an answer to a permission card).
  fireEvent.click(panel.getByRole("button", { name: "Коммит" }));
  await settle();
  expect(screen.getByRole("textbox", { name: "Сообщение коммита" }).hasAttribute("data-own-keys")).toBe(true);
});

test("a turn's end loads the changes again", async () => {
  const s1 = session({ isolation: "worktree", branch: "agent/x", worktree: ROOT, status: "running" });
  const d = new FakeDaemon({ sessions: [s1] });
  await mount(d);
  await answer(d, "changes", changesReply(CHANGES));
  const before = d.of("changes").length;
  await d.push({ t: "session", session: { ...s1, status: "done" } });
  await settle();
  expect(d.of("changes").length).toBe(before + 1);
});

test("no block and no tab: a session without a folder asks nothing, a folder outside git hides them", async () => {
  const d = new FakeDaemon({ sessions: [session({ scratch: true }), session({ id: "s2", title: "plain" })] });
  await mount(d);
  expect(d.of("changes")).toHaveLength(0);
  expect(screen.queryByRole("tab", { name: "Изменения" })).toBeNull();
  await act(async () => openSession("s2"));
  await settle();
  const req = d.of("changes").at(-1) as { reqId: string; id: string };
  expect(req.id).toBe("s2");
  await d.push({ t: "error", reqId: req.reqId, code: "not_git_repo", params: { path: ROOT } });
  await settle();
  expect(screen.queryByRole("tab", { name: "Изменения" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Изменения" })).toBeNull();
});

describe("POLISH-167: the summary in the panel's header", () => {
  /** The panel's row of icons: in the chat header since POLISH-168. */
  const icons = () => screen.getByRole("tablist", { name: "Вкладки правой панели" });

  test("only on «Изменения»: alone in the panel's header, filling it; the body starts with the files", async () => {
    const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/daemon-protocol", worktree: ROOT })] });
    await mount(d);
    await answer(d, "changes", changesReply(CHANGES));
    expect(document.querySelector("[data-changes-summary]")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
    await settle();
    const lead = summary().parentElement!;
    const header = lead.parentElement!;
    // RightPanel's `lead`, alone in the panel's header row (no icons there since POLISH-168), taking it all (`leadFill`).
    expect(header.getAttribute("data-edge")).toBe("bottom");
    expect(header.children).toHaveLength(1);
    expect(header.contains(icons())).toBe(false);
    expect(lead.className).toContain("leadFill");
    const s = within(summary());
    expect(s.getByText("2 файла")).toBeTruthy();
    expect(s.getByText("+5")).toBeTruthy();
    expect(s.getByText("−1")).toBeTruthy();
    expect(s.getByText("agent/daemon-protocol").getAttribute("title")).toBe("agent/daemon-protocol");
    // The buttons keep their names when they drop their words (a narrow panel): `aria-label` and a tooltip.
    for (const name of ["Отменить всё", "Коммит"]) {
      const b = s.getByRole("button", { name });
      expect(b.getAttribute("aria-label")).toBe(name);
      expect(b.getAttribute("title")).toBe(name);
    }
    // Nothing of the summary is left in the body: it starts with the first file.
    const body = screen.getByRole("tabpanel");
    expect(within(body).queryByText("2 файла")).toBeNull();
    expect(within(body).queryByRole("button", { name: "Коммит" })).toBeNull();
    expect(body.firstElementChild!.firstElementChild!.getAttribute("data-path")).toBe("packages/daemon/src/handlers.ts");
    // Other tabs: no summary.
    fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
    expect(document.querySelector("[data-changes-summary]")).toBeNull();
  });

  test("no summary while the changes load or after a failed load (the body says why)", async () => {
    const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
    await mount(d);
    await answer(d, "changes", changesReply(CHANGES));
    fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
    await settle();
    expect(summary()).toBeTruthy();
    await answer(d, "changes", (reqId) => ({ t: "error", reqId, code: "internal" }));
    expect(document.querySelector("[data-changes-summary]")).toBeNull();
  });

  test("the header's buttons work as before: «Коммит» opens the field in the body, «Отменить всё» confirms over the window", async () => {
    const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
    await mount(d);
    await answer(d, "changes", changesReply(CHANGES));
    fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
    await settle();
    const s = within(summary());
    fireEvent.click(s.getByRole("button", { name: "Коммит" }));
    await settle();
    const field = screen.getByRole("textbox", { name: "Сообщение коммита" });
    expect(screen.getByRole("tabpanel").contains(field)).toBe(true);
    expect((s.getByRole("button", { name: "Коммит" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(field, { key: "Escape" });
    expect((s.getByRole("button", { name: "Коммит" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(s.getByRole("button", { name: "Отменить всё" }));
    const dialog = screen.getByRole("dialog");
    // Out of the header (its containment would hold the scrim).
    expect(summary().contains(dialog)).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Отменить всё" }));
    await settle();
    expect(d.of("changes.revert")).toHaveLength(1);
  });

  test("a session in a turn: both buttons off", async () => {
    const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT, status: "running" })] });
    await mount(d);
    await answer(d, "changes", changesReply(CHANGES));
    fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
    await settle();
    await answer(d, "changes", changesReply(CHANGES));
    const s = within(summary());
    expect((s.getByRole("button", { name: "Коммит" }) as HTMLButtonElement).disabled).toBe(true);
    expect((s.getByRole("button", { name: "Отменить всё" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a failed «Отменить всё» from the header scrolls its reason into view", async () => {
    const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/x", worktree: ROOT })] });
    await mount(d);
    await answer(d, "changes", changesReply(CHANGES));
    fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
    await settle();
    const scrolled: Element[] = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      fireEvent.click(within(summary()).getByRole("button", { name: "Отменить всё" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Отменить всё" }));
      await settle();
      await answer(d, "changes.revert", (reqId) => ({ t: "error", reqId, code: "internal" }));
      const alert = screen.getByRole("alert");
      expect(screen.getByRole("tabpanel").contains(alert)).toBe(true);
      expect(scrolled).toContain(alert);
    } finally {
      Element.prototype.scrollIntoView = orig;
    }
  });
});

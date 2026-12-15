import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DaemonClient, type SessionMeta, type SocketLike } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useSessionDrafts } from "@/features/composer/draft";
import { createI18n } from "@/i18n";
import { sidebarActions, useSidebarStore } from "./sidebarStore";
import { groupProjects, moveProject, tildify } from "./tree";

/** Name of a session row's button: its title, then its status (GUI-033). */
const rowName = (title: string) => new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, (в очереди|работает|ждёт ответа|готово|ошибка|остановлено)$`);

function meta(id: string, title: string, repoRoot: string, status: SessionMeta["status"] = "done", recap = ""): SessionMeta {
  return {
    id,
    parentId: null,
    title,
    repoRoot,
    cwd: repoRoot,
    branch: null,
    isolation: "in-place",
    model: { connectionId: "c", modelId: "m" },
    permissionMode: "auto",
    status,
    recap,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** An in-memory daemon behind a SocketLike: init, rename, delete, open. */
class FakeDaemon {
  sessions: SessionMeta[];
  sent: Array<Record<string, unknown>> = [];
  sockets: FakeSocket[] = [];
  failRename = false;
  failDelete = false;
  /** The folder a failed delete names as held. */
  heldFolder = "";
  /** The place it could not go back to. */
  movedFrom = "";
  /** Answer `open` with this error code instead of a snapshot. */
  refuseOpen: string | null = null;
  /** Transcript `open` answers with. */
  messages: unknown[] = [];
  /** Holds `delete` answers until `release()`. */
  holdDelete = false;
  private held: Array<() => void> = [];
  release() {
    for (const f of this.held.splice(0)) f();
  }
  constructor(sessions: SessionMeta[]) {
    this.sessions = sessions;
  }
  broadcast(msg: unknown) {
    for (const s of this.sockets) s.emit(msg);
  }
  handle(sock: FakeSocket, msg: Record<string, unknown>) {
    this.sent.push(msg);
    if (msg.t === "hello") sock.emit({ t: "init", sessions: this.sessions, models: [], defaultModel: null, llmUrl: "", llmOnline: false });
    else if (msg.t === "open")
      sock.emit(this.refuseOpen ? { t: "error", reqId: msg.reqId, code: this.refuseOpen } : { t: "snapshot", id: msg.id, messages: this.messages });
    else if (msg.t === "rename") {
      const s = this.sessions.find((x) => x.id === msg.id)!;
      s.title = String(msg.title);
      // Like SessionManager.rename: the new title goes out first, a failed write follows.
      this.broadcast({ t: "session", session: { ...s } });
      if (this.failRename) sock.emit({ t: "error", reqId: msg.reqId, code: "save_failed", params: { id: msg.id } });
    } else if (msg.t === "delete") {
      if (this.failDelete) {
        sock.emit({ t: "error", reqId: msg.reqId, code: this.heldFolder ? "folder_in_use" : "delete_failed", params: this.heldFolder ? { path: this.heldFolder, ...(this.movedFrom ? { from: this.movedFrom } : {}) } : { id: msg.id } });
        return;
      }
      if (this.holdDelete) {
        this.held.push(() => {
          this.holdDelete = false;
          this.handle(sock, msg);
        });
        return;
      }
      this.sessions = this.sessions.filter((x) => x.id !== msg.id);
      this.broadcast({ t: "sessionDeleted", id: msg.id });
    }
  }
}

class FakeSocket implements SocketLike {
  readyState = 0;
  private listeners: Record<string, Array<(ev: never) => void>> = {};
  constructor(private daemon: FakeDaemon) {
    daemon.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.fire("open", undefined);
    });
  }
  addEventListener(type: string, listener: (ev: never) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  private fire(type: string, ev: unknown) {
    for (const l of this.listeners[type] ?? []) l(ev as never);
  }
  emit(msg: unknown) {
    queueMicrotask(() => this.fire("message", { data: JSON.stringify(msg) }));
  }
  send(data: string) {
    this.daemon.handle(this, JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
    this.fire("close", { code: 1000 });
  }
}

const HOME = "/Users/me";

function mount(daemon: FakeDaemon) {
  const client = new DaemonClient({ url: "ws://test", token: "t", createSocket: () => new FakeSocket(daemon) });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  return client;
}

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSessionDrafts.setState({ drafts: {} });
  useSidebarStore.setState({ collapsed: false, overlayOpen: false, renamingId: null, menu: null, deletingId: null, projectOrder: [] });
  (window as { agent?: unknown }).agent = {
    homeDir: HOME,
    reveal: (p: string) => revealed.push(p),
    prefs: { load: async () => ({}), save: (p: object) => saved.push(p) },
  };
  revealed.length = 0;
  saved.length = 0;
});
afterEach(() => {
  cleanup();
  delete (window as { agent?: unknown }).agent;
});
const revealed: string[] = [];
const saved: object[] = [];

test("projects by name unless dragged, sessions by creation time", () => {
  const sessions = [
    { ...meta("z2", "Z2", "/w/zeta"), createdAt: 5 },
    meta("a1", "A1", "/w/alpha"),
    { ...meta("z1", "Z1", "/w/zeta"), createdAt: 1 },
    meta("m1", "M1", "/w/mu"),
  ];
  const view = (order?: string[]) => groupProjects(sessions, HOME, order).map((g) => `${g.name}:${g.sessions.map((s) => s.id).join(",")}`);
  expect(view()).toEqual(["alpha:a1", "mu:m1", "zeta:z1,z2"]);
  // Saved order first, the rest after by name; saved roots without sessions are skipped.
  expect(view(["/w/zeta", "/gone", "/w/mu"])).toEqual(["zeta:z1,z2", "mu:m1", "alpha:a1"]);
  expect(moveProject(["/a", "/b", "/c"], ["/gone"], "/a", 2)).toEqual(["/b", "/c", "/a", "/gone"]);
  expect(moveProject(["/a", "/b", "/c"], [], "/c", 0)).toEqual(["/c", "/a", "/b"]);
});

test("projects by repoRoot, location with ~", () => {
  const groups = groupProjects(
    [
      meta("a", "A", `${HOME}/dev/code-gremlin`),
      meta("b", "B", `${HOME}/dotfiles`),
      meta("c", "C", `${HOME}/dev/code-gremlin`),
      { ...meta("chip", "Chip", `${HOME}/dev/code-gremlin`), parentId: "a" },
    ],
    HOME,
  );
  expect(groups.map((g) => [g.name, g.location, g.sessions.map((s) => s.id)])).toEqual([
    ["code-gremlin", "~/dev", ["a", "c"]],
    ["dotfiles", "~", ["b"]],
  ]);
  expect(tildify("/Users/meow/x", HOME)).toBe("/Users/meow/x");
  expect(tildify("/opt/x", undefined)).toBe("/opt/x");
});

test("no sessions: «Проектов пока нет»", async () => {
  mount(new FakeDaemon([]));
  expect(await screen.findByText("Проектов пока нет")).toBeTruthy();
});

test("live rows: select, status and recap updates", async () => {
  const daemon = new FakeDaemon([meta("s1", "Первая", `${HOME}/dev/app`, "running", "работает"), meta("s2", "Вторая", `${HOME}/dev/app`)]);
  mount(daemon);
  const row = await screen.findByRole("button", { name: rowName("Вторая") });
  // The project row shows its name; the path is only its tip (POLISH-109).
  expect(screen.getByText("app").getAttribute("title")).toBe(`${HOME}/dev/app`);
  expect(screen.queryByText("~/dev")).toBeNull();
  fireEvent.click(row);
  expect(useOpenSessionStore.getState().openSessionId).toBe("s2");
  expect(row.getAttribute("aria-current")).toBe("true");
  await waitFor(() => expect(daemon.sent.some((m) => m.t === "open" && m.id === "s2")).toBe(true));
  // The chat header shows the open session.
  expect(screen.getAllByText("Вторая").length).toBe(2);
  act(() => daemon.broadcast({ t: "session", session: { ...daemon.sessions[0], status: "done", recap: "готово" } }));
  expect(await screen.findByText("готово")).toBeTruthy();
});

test("rename from the row menu: Enter saves, Escape cancels", async () => {
  const daemon = new FakeDaemon([meta("s1", "Старое", `${HOME}/p`)]);
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Старое»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  let field = screen.getByRole("textbox", { name: "Название сессии" }) as HTMLInputElement;
  expect(field.value).toBe("Старое");
  fireEvent.keyDown(field, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "Название сессии" })).toBeNull();
  expect(daemon.sent.some((m) => m.t === "rename")).toBe(false);

  fireEvent.contextMenu(screen.getByRole("button", { name: rowName("Старое") }).parentElement!);
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  field = screen.getByRole("textbox", { name: "Название сессии" }) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "  Новое  " } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(await screen.findByRole("button", { name: rowName("Новое") })).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Название сессии" })).toBeNull();
  expect(daemon.sent.find((m) => m.t === "rename")).toMatchObject({ id: "s1", title: "Новое" });
});

test("a rejected rename keeps the field and lands in the client's errors", async () => {
  const daemon = new FakeDaemon([meta("s1", "Старое", `${HOME}/p`)]);
  const client = mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Старое»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  const field = screen.getByRole("textbox", { name: "Название сессии" });
  fireEvent.change(field, { target: { value: "Новое" } });
  act(() => client.stop());
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(client.getState().errors).toMatchObject([{ error: { code: "not_connected" }, command: "rename", sessionId: "s1" }]));
  expect(screen.getByRole("textbox", { name: "Название сессии" })).toBeTruthy();
});

test("a write that fails after the new title went out closes the field and lands in errors", async () => {
  const daemon = new FakeDaemon([meta("s1", "Старое", `${HOME}/p`)]);
  daemon.failRename = true;
  const client = mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Старое»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  const field = screen.getByRole("textbox", { name: "Название сессии" });
  fireEvent.change(field, { target: { value: "Новое" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(client.getState().errors).toMatchObject([{ error: { code: "save_failed" }, command: "rename" }]));
  expect(screen.queryByRole("textbox", { name: "Название сессии" })).toBeNull();
  expect(client.getState().errors).toHaveLength(1);
});

test("a draft of a session deleted elsewhere is not sent", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  const client = mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Название сессии" }), { target: { value: "Черновик" } });
  act(() => daemon.broadcast({ t: "sessionDeleted", id: "s1" }));
  await waitFor(() => expect(useSidebarStore.getState().renamingId).toBeNull());
  expect(daemon.sent.some((m) => m.t === "rename")).toBe(false);
  expect(client.getState().errors).toEqual([]);
});

test("a failed delete keeps the dialog and lands in the client's errors", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  daemon.failDelete = true;
  const client = mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect(client.getState().errors).toMatchObject([{ error: { code: "delete_failed" }, command: "delete", sessionId: "s1" }]));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect((within(screen.getByRole("dialog")).getByRole("button", { name: "Отмена" }) as HTMLButtonElement).disabled).toBe(false);
});

test("a folder another program holds: the dialog says which, until the next try", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  daemon.failDelete = true;
  daemon.heldFolder = `${HOME}/w/s1`;
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Папка занята другой программой: ~/w/s1");
  daemon.failDelete = false;
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("a folder that could not go back to its place: the dialog says where it is (WIN-254)", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  daemon.failDelete = true;
  daemon.movedFrom = `${HOME}/w/s1`;
  daemon.heldFolder = `${HOME}/w/s1.gremlin-moved`;
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  const text = (await screen.findByRole("alert")).textContent!;
  expect(text).toContain("Эта папка не удалена, сейчас она здесь: ~/w/s1.gremlin-moved");
  expect(text).toContain("не удалось: ~/w/s1.");
});

test("Windows: the shells of the session and of the chips that go with it end before the delete is sent (WIN-254)", async () => {
  const daemon = new FakeDaemon([
    meta("s1", "Сессия", `${HOME}/p`),
    { ...meta("c1", "Чип 1", `${HOME}/p`), parentId: "s1" },
    { ...meta("c2", "Чип 2", `${HOME}/p`), parentId: "s1" },
    meta("s2", "Другая", `${HOME}/p`),
  ]);
  const closing: Array<{ id: string; gone: () => void }> = [];
  Object.assign(window.agent as object, {
    platform: "windows",
    terminal: { closeSession: (id: string) => new Promise<void>((gone) => void closing.push({ id, gone })) },
  });
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect(closing.map((x) => x.id)).toEqual(["s1", "c1", "c2"]));
  const sent = () => daemon.sent.filter((m) => m.t === "delete");
  for (const x of closing.slice(0, 2)) await act(async () => x.gone());
  expect(sent()).toEqual([]);
  await act(async () => closing[2]!.gone());
  await waitFor(() => expect(sent()).toMatchObject([{ id: "s1", chipIds: ["c1", "c2"] }]));
});

test("show in Finder reveals the session folder", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Показать в Finder/ }));
  expect(revealed).toEqual([`${HOME}/p`]);
  expect(screen.queryByRole("menu")).toBeNull();
});

test("delete: the dialog asks, cancel keeps, confirm deletes and closes the open session", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`), meta("s2", "Другая", `${HOME}/p`)]);
  mount(daemon);
  await screen.findByRole("button", { name: rowName("Сессия") });
  act(() => openSession("s1"));
  const openMenu = () => {
    fireEvent.click(screen.getByRole("button", { name: "Действия с сессией «Сессия»" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
  };
  openMenu();
  let dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Удалить сессию «Сессия»?")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(daemon.sent.some((m) => m.t === "delete")).toBe(false);

  openMenu();
  dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("button", { name: rowName("Сессия") })).toBeNull();
  expect(useOpenSessionStore.getState().openSessionId).toBeNull();
  // An in-place session has no worktree or branch: no options, nothing but the id.
  expect(daemon.sent.find((m) => m.t === "delete")).toEqual({ t: "delete", id: "s1", reqId: expect.any(String) });
});

test("delete takes the session's composer draft, other drafts stay; a failed delete keeps it", async () => {
  useSessionDrafts.setState({ drafts: { s1: "черновик", s2: "другой" } });
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`), meta("s2", "Другая", `${HOME}/p`)]);
  daemon.failDelete = true;
  const client = mount(daemon);
  const remove = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  };
  await remove();
  await waitFor(() => expect(client.getState().errors).toHaveLength(1));
  expect(useSessionDrafts.getState().drafts).toEqual({ s1: "черновик", s2: "другой" });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Отмена" }));

  daemon.failDelete = false;
  daemon.holdDelete = true;
  await remove();
  // Gone at the confirmation, before the daemon answers.
  expect(useSessionDrafts.getState().drafts).toEqual({ s2: "другой" });
  act(() => daemon.release());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(useSessionDrafts.getState().drafts).toEqual({ s2: "другой" });
});

test("⌘B collapses: controls move to the header, the left edge floats the sidebar", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  const row = await screen.findByRole("button", { name: rowName("Сессия") });
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  expect(useSidebarStore.getState().collapsed).toBe(true);
  // The docked sidebar folds away but stays mounted (no rebuild of the tree, GUI-017).
  expect(row.isConnected).toBe(true);
  expect(row.closest("aside")!.hasAttribute("inert")).toBe(true);
  expect(screen.queryByRole("button", { name: rowName("Сессия") })).toBeNull();
  expect(screen.getByRole("button", { name: "Закрепить сайдбар" })).toBeTruthy();

  fireEvent.pointerEnter(document.querySelector(".edge")!);
  expect(document.querySelector(".overlay")!.hasAttribute("data-open")).toBe(true);
  expect(screen.getByRole("button", { name: rowName("Сессия") })).toBeTruthy();
  fireEvent.pointerLeave(document.querySelector(".overlay")!);
  expect(document.querySelector(".overlay")!.hasAttribute("data-open")).toBe(false);
  expect(screen.queryByRole("button", { name: rowName("Сессия") })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Закрепить сайдбар" }));
  expect(useSidebarStore.getState().collapsed).toBe(false);
  expect(screen.getByRole("button", { name: rowName("Сессия") })).toBe(row);
  expect(row.closest("aside")!.hasAttribute("inert")).toBe(false);
  expect(screen.queryByRole("button", { name: "Закрепить сайдбар" })).toBeNull();
});

test("pinning the floating sidebar puts it away over the docked one", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  const row = await screen.findByRole("button", { name: rowName("Сессия") });
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  fireEvent.pointerEnter(document.querySelector(".edge")!);
  expect(document.querySelector(".overlay")!.hasAttribute("data-open")).toBe(true);
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  expect(useSidebarStore.getState().collapsed).toBe(false);
  // The floating sidebar stays to fade out, then goes; the edge strip is gone at once.
  expect(document.querySelector(".edge")).toBeNull();
  expect(document.querySelector(".overlay")!.hasAttribute("data-open")).toBe(false);
  await waitFor(() => expect(document.querySelector(".overlay")).toBeNull());
  expect(screen.getAllByRole("button", { name: rowName("Сессия") })).toEqual([row]);
});

test("the «sidebar» icon of the collapsed header floats the sidebar out", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  await screen.findByRole("button", { name: rowName("Сессия") });
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  const icon = screen.getByRole("button", { name: "Закрепить сайдбар" });
  const overlay = () => document.querySelector(".overlay")!;
  fireEvent.pointerEnter(icon);
  expect(overlay().hasAttribute("data-open")).toBe(true);
  // Into the floating sidebar keeps it.
  fireEvent.pointerLeave(icon, { relatedTarget: overlay().querySelector("nav") });
  expect(overlay().hasAttribute("data-open")).toBe(true);
  fireEvent.pointerLeave(overlay());
  expect(overlay().hasAttribute("data-open")).toBe(false);
  // Anywhere else puts it away.
  fireEvent.pointerEnter(icon);
  fireEvent.pointerLeave(icon, { relatedTarget: document.body });
  expect(overlay().hasAttribute("data-open")).toBe(false);
});

test("the rename field lives only in the sidebar on screen", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  await screen.findByRole("button", { name: rowName("Сессия") });
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  act(() => sidebarActions.startRename("s1"));
  // The collapsed window floats the sidebar out for the field; the folded docked tree has none.
  expect(document.querySelector(".overlay")!.hasAttribute("data-open")).toBe(true);
  expect(document.querySelectorAll("input")).toHaveLength(1);
  expect(document.querySelector(".overlay input")).toBeTruthy();
});

test("⌘N leaves the open session for the new session state", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  await screen.findByRole("button", { name: rowName("Сессия") });
  act(() => openSession("s1"));
  fireEvent.keyDown(window, { key: "n", metaKey: true });
  expect(useOpenSessionStore.getState().openSessionId).toBeNull();
});

test("leaving the rename field saves", async () => {
  const daemon = new FakeDaemon([meta("s1", "Старое", `${HOME}/p`)]);
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Старое»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  const field = screen.getByRole("textbox", { name: "Название сессии" });
  fireEvent.change(field, { target: { value: "Ушли из поля" } });
  fireEvent.blur(field);
  expect(await screen.findByRole("button", { name: rowName("Ушли из поля") })).toBeTruthy();
});

test("dragging a project row reorders projects and remembers the order", async () => {
  mount(new FakeDaemon([meta("a", "A", "/w/alpha"), meta("b", "B", "/w/beta")]));
  await screen.findByRole("button", { name: rowName("A") });
  const names = () => [...document.querySelectorAll("[data-project-row]")].map((r) => r.textContent);
  expect(names()).toEqual(["alpha", "beta"]);
  const row = document.querySelector("[data-project-row]")!;
  fireEvent.pointerDown(row, { button: 0, pointerId: 1, clientY: 0 });
  fireEvent.pointerMove(row, { pointerId: 1, clientY: 100 });
  expect(document.querySelector("[data-dragged]")).toBeTruthy();
  fireEvent.pointerUp(row, { pointerId: 1, clientY: 100 });
  expect(names()).toEqual(["beta", "alpha"]);
  expect(saved.at(-1)).toEqual({ projectOrder: ["/w/beta", "/w/alpha"] });
  expect(document.querySelector("[data-dragged]")).toBeNull();
});

test("the open session is remembered, and one that is gone falls back to a new session", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  useOpenSessionStore.setState({ openSessionId: "s1" });
  mount(daemon);
  await waitFor(() => expect(daemon.sent.some((m) => m.t === "open" && m.id === "s1")).toBe(true));
  expect(saved).toContainEqual({ lastSessionId: "s1" });
  cleanup();
  useOpenSessionStore.setState({ openSessionId: "gone" });
  const other = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  mount(other);
  await waitFor(() => expect(useOpenSessionStore.getState().openSessionId).toBeNull());
});

test("a delete in flight cannot be dismissed", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  daemon.holdDelete = true;
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Удалить/ }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect((within(dialog).getByRole("button", { name: "Отмена" }) as HTMLButtonElement).disabled).toBe(true));
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  act(() => daemon.release());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("leaving the left edge without entering the floating sidebar puts it away", async () => {
  mount(new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]));
  await screen.findByRole("button", { name: rowName("Сессия") });
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  const edge = document.querySelector(".edge")!;
  fireEvent.pointerEnter(edge);
  expect(screen.getByRole("button", { name: rowName("Сессия") })).toBeTruthy();
  fireEvent.pointerLeave(edge, { relatedTarget: document.body });
  expect(screen.queryByRole("button", { name: rowName("Сессия") })).toBeNull();
});

test("selecting a session while the daemon is away switches the transcript", async () => {
  const daemon = new FakeDaemon([meta("a", "A", `${HOME}/p`), meta("b", "B", `${HOME}/p`)]);
  const client = mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: rowName("A") }));
  await waitFor(() => expect(client.getState().transcript?.sessionId).toBe("a"));
  act(() => daemon.sockets[0]!.close());
  fireEvent.click(screen.getByRole("button", { name: rowName("B") }));
  expect(client.getState().transcript?.sessionId).toBe("b");
});

test("one project for a folder with and without a trailing slash", () => {
  const groups = groupProjects([meta("a", "A", "/w/p"), meta("b", "B", "/w/p/")], HOME, ["/w/p/"]);
  expect(groups.map((g) => [g.root, g.sessions.length])).toEqual([["/w/p", 2]]);
});

test("⌘B while renaming saves the edited title", async () => {
  const daemon = new FakeDaemon([meta("s1", "Старое", `${HOME}/p`)]);
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Старое»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Название сессии" }), { target: { value: "Черновик" } });
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  await waitFor(() => expect(daemon.sent.find((m) => m.t === "rename")).toMatchObject({ title: "Черновик" }));
});

test("a session deleted elsewhere ends its rename", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  mount(daemon);
  fireEvent.click(await screen.findByRole("button", { name: "Действия с сессией «Сессия»" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Переименовать/ }));
  act(() => daemon.broadcast({ t: "sessionDeleted", id: "s1" }));
  await waitFor(() => expect(useSidebarStore.getState().renamingId).toBeNull());
});

test("the open session's transcript fills the chat, opened once (GUI-013)", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  daemon.messages = [{ role: "user", text: "Привет, транскрипт", timestamp: 0 }];
  useOpenSessionStore.setState({ openSessionId: "s1" });
  mount(daemon);
  await screen.findByText("Привет, транскрипт");
  expect(daemon.sent.filter((m) => m.t === "open")).toHaveLength(1);
  act(() => openSession(null));
  expect(screen.queryByText("Привет, транскрипт")).toBeNull();
});

test("a session the daemon does not know any more falls back to a new session (GUI-013)", async () => {
  const daemon = new FakeDaemon([meta("s1", "Сессия", `${HOME}/p`)]);
  daemon.refuseOpen = "unknown_session";
  useOpenSessionStore.setState({ openSessionId: "s1" });
  mount(daemon);
  await waitFor(() => expect(useOpenSessionStore.getState().openSessionId).toBeNull());
});

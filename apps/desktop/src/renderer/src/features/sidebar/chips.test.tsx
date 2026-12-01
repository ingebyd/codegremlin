// CHIP-025: the chip tree (project -> root sessions -> chips), chip rows with their statuses and
// recaps, the chip count of a parent, and the header of an open chip (path «Parent / Chip», the
// parent as a link, «Остановить» / «Продолжить») wired to the daemon client.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { getOpenSessionId, openSession, useOpenSessionStore } from "@/app/openSession";
import { ChatHeader } from "@/features/chat-header/ChatHeader";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { chipActionOf } from "./connected";
import { SessionTree } from "./SessionTree";
import { groupProjects } from "./tree";

const ROOT = "/Users/me/dev/coding-agent";
const parent = (over: Partial<SessionMeta> = {}) => session({ id: "p", title: "Демон: протокол сессий", repoRoot: ROOT, status: "waiting", recap: "Ждёт разрешения", createdAt: 1, ...over });
const chip = (id: string, title: string, status: SessionMeta["status"], recap: string, createdAt: number, over: Partial<SessionMeta> = {}) =>
  session({ id, parentId: "p", title, repoRoot: ROOT, status, recap, createdAt, ...over });

const CHIPS = [
  chip("c3", "Схема SQLite", "done", "3 файла, готово к слиянию", 4),
  chip("c1", "Тесты worktree", "running", "pnpm test: 41 из 58", 2),
  chip("c4", "Обрезка вывода bash", "queued", "Ждёт llama.app", 5),
  chip("c2", "Парсер ответа", "stopped", "Остановлен вами", 3),
];

const ui = (node: React.ReactNode) => <I18nextProvider i18n={createI18n("ru")}>{node}</I18nextProvider>;

afterEach(cleanup);

describe("tree model", () => {
  test("chips go under their parent by creation time; the parent stays a root session", () => {
    const other = session({ id: "o", title: "Профили", repoRoot: ROOT, createdAt: 6 });
    const [g] = groupProjects([...CHIPS, other, parent()], "/Users/me");
    expect(g!.sessions.map((x) => x.id)).toEqual(["p", "o"]);
    expect(g!.chips.get("p")!.map((x) => x.id)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(g!.chips.has("o")).toBe(false);
  });

  test("a chip without its parent in the list is shown as a root session", () => {
    const [g] = groupProjects([chip("c1", "Сирота", "done", "", 2)], undefined);
    expect(g!.sessions.map((x) => x.id)).toEqual(["c1"]);
    expect(g!.chips.size).toBe(0);
  });

  test("a chip of a chip (not made by the daemon) stays reachable as a root row", () => {
    const nested = chip("n", "Вложенный", "done", "", 9, { parentId: "c1" });
    const [g] = groupProjects([parent(), CHIPS[1]!, nested], undefined);
    expect(g!.sessions.map((x) => x.id)).toEqual(["p", "n"]);
    expect(g!.chips.get("p")!.map((x) => x.id)).toEqual(["c1"]);
  });

  test("ids that are Object.prototype names are plain keys", () => {
    const p = session({ id: "constructor", repoRoot: ROOT });
    const c = session({ id: "toString", parentId: "constructor", repoRoot: ROOT, createdAt: 2 });
    const [g] = groupProjects([p, c], undefined);
    expect(g!.chips.get("constructor")!.map((x) => x.id)).toEqual(["toString"]);
  });
});

describe("tree rows", () => {
  const tree = (activeId: string | null) =>
    render(ui(<SessionTree projects={groupProjects([parent(), ...CHIPS, session({ id: "o", title: "Профили", repoRoot: ROOT, createdAt: 9 })], "/Users/me")} activeId={activeId} />));

  test("chip rows follow their parent, indented, with status, title and recap", () => {
    const { container } = tree(null);
    const rows = [...container.querySelectorAll<HTMLElement>("[data-session-id]")];
    expect(rows.map((r) => r.dataset.sessionId)).toEqual(["p", "c1", "c2", "c3", "c4", "o"]);
    expect(rows.map((r) => r.hasAttribute("data-chip"))).toEqual([false, true, true, true, true, false]);
    expect(rows.slice(1, 5).map((r) => r.querySelector("[data-status]")!.getAttribute("data-status"))).toEqual(["running", "stopped", "done", "queued"]);
    expect(within(rows[4]!).getByText("Ждёт llama.app")).toBeTruthy();
    expect(within(rows[2]!).getByText("Остановлен вами")).toBeTruthy();
  });

  test("the parent shows its chip count; chips and childless sessions do not", () => {
    const { container } = tree(null);
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
    expect(row("p").textContent).toContain("4");
    expect(screen.getByRole("button", { name: "Демон: протокол сессий, 4 чипа, ждёт ответа" })).toBeTruthy();
    expect(row("c1").textContent).toBe("Тесты worktreepnpm test: 41 из 58");
    expect(row("o").textContent).not.toMatch(/\d/);
  });

  test("an open chip: its row is active, its project folder open, its parent's title strong", () => {
    const { container } = tree("c2");
    expect(screen.getByRole("button", { name: "Парсер ответа, остановлено", current: true })).toBeTruthy();
    expect(container.querySelector("svg.lucide-folder-open")).toBeTruthy();
    const title = (id: string) => container.querySelector(`[data-session-id="${id}"] span[class*="title"]`)!.className;
    expect(title("p")).toMatch(/strong/);
    expect(title("c2")).not.toMatch(/strong/);
    expect(title("o")).not.toMatch(/strong/);
  });

  test("a root removed above keeps the rows below mounted (an open rename field is not remounted)", () => {
    const other = session({ id: "o", title: "Профили", repoRoot: ROOT, createdAt: 0 });
    const projects = (list: SessionMeta[]) => groupProjects(list, undefined);
    const { container, rerender } = render(ui(<SessionTree projects={projects([other, parent(), ...CHIPS])} activeId={null} renamingId="c1" onRenameSubmit={() => {}} />));
    const field = container.querySelector("input")!;
    rerender(ui(<SessionTree projects={projects([parent(), ...CHIPS])} activeId={null} renamingId="c1" onRenameSubmit={() => {}} />));
    expect(container.querySelector("input")).toBe(field);
  });

  test("selecting a chip row opens the chip", () => {
    const picked: string[] = [];
    render(ui(<SessionTree projects={groupProjects([parent(), ...CHIPS], undefined)} activeId={null} onSelect={(id) => picked.push(id)} />));
    fireEvent.click(screen.getByRole("button", { name: "Тесты worktree, работает" }));
    expect(picked).toEqual(["c1"]);
  });
});

describe("queue and branch marks (CHIP-024 queueReason)", () => {
  const busy = { code: "connection_busy" as const, params: { connectionId: "local", connection: "local", limit: 2 } };
  const offline = (connection: string) => ({ code: "connection_offline" as const, params: { connectionId: "local", connection, url: "http://x" } });
  const rows = (list: SessionMeta[], connectionName?: string) =>
    render(ui(<SessionTree projects={groupProjects([parent(), ...list], undefined)} activeId={null} connectionName={connectionName} />)).container;
  const row = (c: HTMLElement, id: string) => c.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
  const titleClass = (c: HTMLElement, id: string) => row(c, id).querySelector('span[class*="title"]')!.className;

  test("«В очереди» for a busy connection, the title quiet", () => {
    const c = rows([chip("q", "Очередь", "queued", "старый итог", 2, { queueReason: busy })]);
    expect(row(c, "q").textContent).toBe("ОчередьВ очереди");
    expect(titleClass(c, "q")).toMatch(/quiet/);
  });

  test("«Ждёт <connection>» while the server is down, the title bright (screen 15)", () => {
    const c = rows([chip("w", "Ждёт", "queued", "", 2, { queueReason: offline("llama.app") })]);
    expect(row(c, "w").textContent).toBe("ЖдётЖдёт llama.app");
    expect(titleClass(c, "w")).not.toMatch(/quiet/);
  });

  test("a connection the daemon only knows by id takes the app's name for it", () => {
    const c = rows([chip("w", "Чип", "queued", "", 2, { queueReason: offline("local") })], "llama.app");
    expect(row(c, "w").textContent).toBe("ЧипЖдёт llama.app");
  });

  test("a session that failed before any reply shows its error; with a recap, the recap (CHIP-028)", () => {
    const c = rows([
      chip("e", "Упал", "error", "", 2, { error: { code: "llm_error" } }),
      chip("f", "Упал позже", "error", "Прошлый итог", 3, { error: { code: "llm_error" } }),
      chip("s", "Остановлен", "stopped", "", 4),
    ]);
    expect(row(c, "e").textContent).toBe("УпалСервер модели вернул ошибку, ход остановлен");
    expect(row(c, "f").textContent).toBe("Упал позжеПрошлый итог");
    expect(row(c, "s").textContent).toBe("Остановлен");
  });

  test("not queued: the daemon's recap, even with a stale reason", () => {
    const c = rows([chip("d", "Чип", "done", "Готово", 2, { queueReason: busy })]);
    expect(row(c, "d").textContent).toBe("ЧипГотово");
  });

  test("an in-place session has no branch mark; a worktree one has", () => {
    const c = rows([chip("wt", "В worktree", "done", "итог", 2, { branch: "agent/x", isolation: "worktree" })]);
    expect(row(c, "p").querySelector("svg.lucide-git-branch")).toBeNull();
    expect(row(c, "wt").querySelector("svg.lucide-git-branch")).not.toBeNull();
  });
});

describe("chip header", () => {
  test("branch pill after the title; none for an in-place session", () => {
    const { rerender } = render(ui(<ChatHeader title="Чип" branch="agent/worktree-tests" />));
    expect(screen.getByText("agent/worktree-tests")).toBeTruthy();
    rerender(ui(<ChatHeader title="Чип" branch={null} />));
    expect(screen.queryByText(/agent\//)).toBeNull();
  });

  test("path «Parent / Chip»: the parent is a button that opens it", () => {
    const opened: string[] = [];
    render(ui(<ChatHeader title="Тесты worktree" parent={{ title: "Демон: протокол сессий", onOpen: () => opened.push("p") }} />));
    fireEvent.click(screen.getByRole("button", { name: "Открыть сессию «Демон: протокол сессий»" }));
    expect(opened).toEqual(["p"]);
    expect(screen.getByText("/")).toBeTruthy();
    expect(screen.getByText("Тесты worktree")).toBeTruthy();
  });

  test("«Остановить» and «Продолжить» call their action; a root session has neither path nor button", () => {
    const clicks: string[] = [];
    const { rerender } = render(ui(<ChatHeader title="Чип" parent={{ title: "Р" }} chipAction={{ kind: "stop", onClick: () => clicks.push("stop") }} />));
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    rerender(ui(<ChatHeader title="Чип" parent={{ title: "Р" }} chipAction={{ kind: "resume", onClick: () => clicks.push("resume") }} />));
    fireEvent.click(screen.getByRole("button", { name: "Продолжить" }));
    expect(clicks).toEqual(["stop", "resume"]);
    rerender(ui(<ChatHeader title="Сессия" />));
    expect(screen.queryByRole("button", { name: /Остановить|Продолжить|Открыть сессию/ })).toBeNull();
  });

  test("a held Enter does not press the button again", () => {
    render(ui(<ChatHeader title="Чип" parent={{ title: "Р" }} chipAction={{ kind: "resume" }} />));
    const b = screen.getByRole("button", { name: "Продолжить" });
    expect(fireEvent.keyDown(b, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(b, { key: "Enter" })).toBe(true);
  });

  test("status to action: stop while it works or waits, continue once stopped or failed, none when done", () => {
    expect((["running", "waiting", "queued", "stopped", "error", "done"] as const).map(chipActionOf)).toEqual(["stop", "stop", "stop", "resume", "resume", null]);
  });
});

describe("in the window", () => {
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
    usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [] });
  });
  afterEach(() => {
    delete window.agent;
  });

  async function mount(sessions: SessionMeta[]) {
    const d = new FakeDaemon({ sessions });
    render(
      ui(
        <DaemonProvider client={d.client}>
          <ConnectedMainWindow />
        </DaemonProvider>,
      ),
    );
    await settle();
    return d;
  }

  /** The chat card's header row (the first card header; the right panel's comes after it). */
  const header = () => document.querySelector<HTMLElement>('[data-stroke="line"][data-edge="bottom"]')!;

  test("an open chip: the path to its parent, «Остановить» aborts it, the parent link opens the parent", async () => {
    const d = await mount([parent(), chip("c1", "Тесты worktree", "running", "pnpm test", 2)]);
    await act(async () => openSession("c1"));
    fireEvent.click(within(header()).getByRole("button", { name: "Остановить" }));
    expect(d.of("abort")).toMatchObject([{ id: "c1" }]);

    await d.push({ t: "session", session: chip("c1", "Тесты worktree", "stopped", "Остановлен вами", 2) });
    fireEvent.click(within(header()).getByRole("button", { name: "Продолжить" }));
    expect(d.of("resume")).toMatchObject([{ id: "c1" }]);

    await d.push({ t: "session", session: chip("c1", "Тесты worktree", "done", "Готово", 2) });
    expect(within(header()).queryByRole("button", { name: /Остановить|Продолжить/ })).toBeNull();

    fireEvent.click(within(header()).getByRole("button", { name: "Открыть сессию «Демон: протокол сессий»" }));
    expect(getOpenSessionId()).toBe("p");
    expect(within(header()).queryByRole("button", { name: /Открыть сессию/ })).toBeNull();
    expect(within(header()).queryByRole("button", { name: "Остановить" })).toBeNull();
  });

  test("without the daemon the chip button is inactive", async () => {
    const d = await mount([parent(), chip("c1", "Тесты worktree", "running", "pnpm test", 2)]);
    await act(async () => openSession("c1"));
    await d.drop({});
    const stop = within(header()).getByRole("button", { name: "Остановить" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
  });

  test("a rejected «Продолжить» shows its error under the composer until the status moves on", async () => {
    const d = await mount([parent(), chip("c1", "Тесты worktree", "stopped", "Остановлен", 2)]);
    await act(async () => openSession("c1"));
    fireEvent.click(within(header()).getByRole("button", { name: "Продолжить" }));
    const reqId = (d.of("resume")[0] as unknown as { reqId: string }).reqId;
    await d.push({ t: "error", reqId, code: "worktree_missing", params: { path: "/w/c1" } });
    expect(screen.getByRole("alert").textContent).toBe("Папка worktree пропала: /w/c1");
    await d.push({ t: "session", session: chip("c1", "Тесты worktree", "error", "worktree", 2) });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a rejected «Остановить» says so; pressing again clears the line", async () => {
    const d = await mount([parent(), chip("c1", "Тесты worktree", "running", "", 2)]);
    await act(async () => openSession("c1"));
    fireEvent.click(within(header()).getByRole("button", { name: "Остановить" }));
    await d.push({ t: "error", reqId: (d.of("abort")[0] as unknown as { reqId: string }).reqId, code: "internal" });
    expect(screen.getByRole("alert").textContent).toBe("Не удалось остановить (internal)");
    fireEvent.click(within(header()).getByRole("button", { name: "Остановить" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("the header shows the branch of a worktree session", async () => {
    await mount([parent({ branch: "agent/daemon", isolation: "worktree" })]);
    await act(async () => openSession("p"));
    expect(within(header()).getByText("agent/daemon")).toBeTruthy();
  });

  test("row menu «Остановить»: active for a working chip (sends abort), inactive for a done session", async () => {
    const d = await mount([parent({ status: "done" }), chip("c1", "Тесты worktree", "running", "", 2)]);
    fireEvent.click(screen.getByRole("button", { name: "Действия с сессией «Тесты worktree»" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Остановить/ }));
    expect(d.of("abort")).toMatchObject([{ id: "c1" }]);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Действия с сессией «Демон: протокол сессий»" }));
    const stop = screen.getByRole("menuitem", { name: /Остановить/ });
    expect((stop as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(stop);
    expect(d.of("abort")).toHaveLength(1);
  });

  test("the sidebar shows new chips under their parent as the daemon reports them", async () => {
    const d = await mount([parent()]);
    expect(screen.getByRole("button", { name: "Демон: протокол сессий, ждёт ответа" })).toBeTruthy();
    await d.push({ t: "session", session: chip("c1", "Тесты worktree", "queued", "В очереди", 2) });
    expect(screen.getByRole("button", { name: "Демон: протокол сессий, 1 чип, ждёт ответа" })).toBeTruthy();
    const row = document.querySelector<HTMLElement>('[data-session-id="c1"]')!;
    expect(row.hasAttribute("data-chip")).toBe(true);
    expect(row.querySelector("[data-status]")!.getAttribute("data-status")).toBe("queued");
  });
});

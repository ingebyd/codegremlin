// POLISH-109: a sidebar project row shows no path (the full path is the tip of its name); on hover and
// keyboard focus a «+» takes the path's place and starts a new session in that project, or without a
// folder for «Без папки». The «+» neither collapses the project nor starts a drag.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft } from "@/features/composer/draft";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../shared/api";

const MODELS = [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }];
const GREMLIN = "/Users/me/dev/Code-Gremlin";
const CRM = "/Users/me/dev/FDL-crm";
const SCRATCH = "/Users/me/.code-gremlin/scratch/x1";
const SESSIONS = [
  session({ id: "g1", title: "Демон", repoRoot: GREMLIN, cwd: GREMLIN, createdAt: 1 }),
  session({ id: "c1", title: "Проект", repoRoot: CRM, cwd: CRM, createdAt: 2 }),
  session({ id: "x1", title: "Привет", repoRoot: SCRATCH, cwd: SCRATCH, scratch: true, createdAt: 3 }),
];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: vi.fn(async () => "/Users/me/other"),
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null, newSessionAsk: null });
  useSidebarStore.setState({ projectOrder: [], collapsedProjects: [] });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function mount(children: ReactNode, language: "ru" | "en" = "ru") {
  const d = new FakeDaemon({ models: MODELS, sessions: SESSIONS });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
  return d;
}

const group = (name: string) => screen.getByRole("group", { name });
const row = (name: string) => group(name).querySelector<HTMLElement>("[data-project-row]")!;
const plus = (name: string) => within(group(name)).getByRole("button", { name: /^(Новая сессия (в|без)|New session (in|without))/ });
const titles = (name: string) => [...group(name).querySelectorAll("[data-row-title]")].map((x) => x.textContent);

describe("the project row", () => {
  test("no path on the row; the full path is the name's tip", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    expect(screen.queryByText("~/dev")).toBeNull();
    const name = within(row("Code-Gremlin")).getByText("Code-Gremlin");
    expect(name.getAttribute("title")).toBe(GREMLIN);
    expect(row("Code-Gremlin").getAttribute("title")).toBeNull();
    // No «Без папки» group any more (POLISH-113): those sessions are chats.
    expect(screen.queryByRole("group", { name: "Без папки" })).toBeNull();
  });

  test("the «+» is a focusable button in the row, named after the project, its place kept", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    const add = plus("Code-Gremlin");
    expect(add.getAttribute("aria-label")).toBe("Новая сессия в Code-Gremlin");
    expect(add.getAttribute("title")).toBe("Новая сессия в Code-Gremlin");
    // Same-named projects differ by the path in the description (codex round 2).
    expect(add.getAttribute("aria-description")).toBe(GREMLIN);
    // Always rendered (hidden by opacity, shown by :hover and :focus-visible), so the row does not move.
    expect(row("Code-Gremlin").contains(add)).toBe(true);
    add.focus();
    expect(document.activeElement).toBe(add);
  });

  test("English names", async () => {
    mount(<ConnectedMainWindow />, "en");
    await settle();
    expect(plus("Code-Gremlin").getAttribute("aria-label")).toBe("New session in Code-Gremlin");
  });
});

describe("a new session from the «+»", () => {
  test("in the project: the form opens with its folder, from an open session of another project", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => openSession("c1"));
    await settle();
    await act(async () => fireEvent.click(plus("Code-Gremlin")));
    await settle();
    expect(useOpenSessionStore.getState().openSessionId).toBeNull();
    expect(screen.getByText("Новая сессия в Code-Gremlin")).toBeTruthy();
    // The project field holds that folder.
    expect(screen.getByText("~/dev/Code-Gremlin")).toBeTruthy();
  });

  test("the same «+» again puts back the project's folder after another was picked", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => fireEvent.click(plus("FDL-crm")));
    await settle();
    expect(screen.getByText("Новая сессия в FDL-crm")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Выбрать папку" })));
    await settle();
    expect(screen.getByText("Новая сессия в other")).toBeTruthy();
    await act(async () => fireEvent.click(plus("FDL-crm")));
    await settle();
    expect(screen.getByText("Новая сессия в FDL-crm")).toBeTruthy();
  });

  test("opening a session afterwards: «Новая сессия» follows that session's project again", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => fireEvent.click(plus("Code-Gremlin")));
    await settle();
    await act(async () => openSession("c1"));
    await settle();
    expect(useOpenSessionStore.getState().newSessionAsk).toBeNull();
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Новая сессия" })[0]!));
    await settle();
    expect(screen.getByText("Новая сессия в FDL-crm")).toBeTruthy();
  });
});

describe("«+» while the form is on screen (codex round 1)", () => {
  test("the text field takes the keyboard again", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => fireEvent.click(plus("FDL-crm")));
    await settle();
    plus("Code-Gremlin").focus();
    await act(async () => fireEvent.click(plus("Code-Gremlin")));
    await settle();
    expect(screen.getByText("Новая сессия в Code-Gremlin")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
  });

  test("a create still in flight does not take the window out of the project asked for later", async () => {
    const d = mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => fireEvent.click(plus("FDL-crm")));
    await settle();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "задача" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter", metaKey: true }));
    const [create] = d.of("create");
    expect(create).toMatchObject({ cwd: CRM, prompt: "задача" });
    await act(async () => fireEvent.click(plus("Code-Gremlin")));
    await settle();
    await d.push({ t: "created", reqId: create!.reqId, id: "c2" });
    await d.push({ t: "session", session: session({ id: "c2", title: "задача", repoRoot: CRM, cwd: CRM, createdAt: 9, status: "queued" }) });
    await settle();
    expect(useOpenSessionStore.getState().openSessionId).toBeNull();
    expect(screen.getByText("Новая сессия в Code-Gremlin")).toBeTruthy();
    // The session is there in its project.
    expect(within(group("FDL-crm")).getByText("задача")).toBeTruthy();
  });

  test("a create that fails after the «+» shows no error under the other project (codex round 2)", async () => {
    const d = mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => fireEvent.click(plus("FDL-crm")));
    await settle();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "задача" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter", metaKey: true }));
    const [create] = d.of("create");
    await act(async () => fireEvent.click(plus("Code-Gremlin")));
    await settle();
    await d.push({ t: "error", reqId: create!.reqId, code: "llm_unreachable", params: { url: "x" } });
    await settle();
    expect(screen.queryByText("Сервер модели не отвечает")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).readOnly).toBe(false);
  });
});

describe("the «+» and the row's other gestures", () => {
  test("a click on it does not collapse the project; the folder still does", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    await act(async () => fireEvent.click(plus("Code-Gremlin")));
    expect(titles("Code-Gremlin")).toEqual(["Демон"]);
    expect(useSidebarStore.getState().collapsedProjects).toEqual([]);
    fireEvent.click(within(group("Code-Gremlin")).getByRole("button", { name: /^Свернуть Code-Gremlin/ }));
    expect(titles("Code-Gremlin")).toEqual([]);
  });

  test("a press on it starts no drag; the row itself still drags", async () => {
    mount(<ConnectedMainWindow />);
    await settle();
    const r = row("FDL-crm");
    fireEvent.pointerDown(plus("FDL-crm"), { button: 0, pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(r, { pointerId: 1, clientY: 100 });
    expect(r.closest("[data-dragging]")).toBeNull();
    fireEvent.pointerUp(r, { pointerId: 1, clientY: 100 });
    expect(useSidebarStore.getState().projectOrder).toEqual([]);
    fireEvent.pointerDown(r, { button: 0, pointerId: 2, clientY: 0 });
    fireEvent.pointerMove(r, { pointerId: 2, clientY: 100 });
    expect(r.closest("[data-dragging]")).not.toBeNull();
    fireEvent.pointerUp(r, { pointerId: 2, clientY: 100 });
  });
});

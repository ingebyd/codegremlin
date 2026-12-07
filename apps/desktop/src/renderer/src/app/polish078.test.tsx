// POLISH-078: a session without a folder; POLISH-113 made them chats: the «Проекты» mode has no «Без папки»
// group and its new session needs a folder, the «Чат» mode lists them and starts chats. Its delete still warns
// that its folder goes too.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { ConnectedDeleteDialog } from "@/features/chips/ConnectedDeleteDialog";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { NewSessionChat, resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft } from "@/features/composer/draft";
import { groupProjects, SCRATCH_GROUP } from "@/features/sidebar/tree";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { defaultsActions, useDefaultsStore } from "@/features/settings/defaults/defaultsStore";
import { CONNECTIONS, MODELS as SCANS } from "@/stand/screens/settings";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../shared/api";

const MODELS = [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }];
const SCRATCH = "/Users/me/.code-gremlin/scratch/x1";
const scratch = (over: Parameters<typeof session>[0] = {}) =>
  session({ id: "x1", title: "Привет", repoRoot: SCRATCH, cwd: SCRATCH, scratch: true, createdAt: 2, ...over });

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: vi.fn(async () => null),
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function mount(d: FakeDaemon, children: ReactNode, language: "ru" | "en" = "ru") {
  return render(
    <I18nextProvider i18n={createI18n(language)}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
}

describe("send without a folder", () => {
  // POLISH-113: a session without a folder is a chat now; the «Проекты» screen waits for a folder.
  test("projects: without a folder the message waits for one; nothing is sent", async () => {
    const d = new FakeDaemon({ models: MODELS, sessions: [] });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("menuitem", { name: /qwen3.8-27b/ }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "привет" } });
    // Grey, and a send asks for the folder instead (POLISH-208).
    expect(screen.getByRole("button", { name: "Отправить" }).dataset.blocked).toBe("");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    });
    expect(window.agent!.pickFolder).toHaveBeenCalledTimes(1);
    expect(d.of("create")).toEqual([]);
  });

  test("a chat does not wait for the chip model either (POLISH-078, codex round 1)", async () => {
    // The default chip model is on a connection whose scan has not answered yet.
    const [local, other] = CONNECTIONS;
    useDefaultsStore.setState({ chipModel: { connectionId: other!.id, modelId: "x" } });
    const d = new FakeDaemon({ models: MODELS, sessions: [] });
    mount(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    await d.push({ t: "connections", connections: [local!, other!], defaultConnectionId: local!.id });
    await d.push({ t: "connectionModels", ...SCANS[local!.id]! });
    await settle();
    const first = screen.queryAllByRole("menuitem").find((m) => m.textContent?.includes(SCANS[local!.id]!.models[0]!.id));
    if (first) fireEvent.click(first);
    else {
      fireEvent.click(screen.getByRole("button", { name: /Выбрать модель/ }));
      fireEvent.click(screen.getAllByRole("menuitem").find((m) => m.textContent?.includes(SCANS[local!.id]!.models[0]!.id))!);
    }
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "привет" } });
    expect((screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("create")).toMatchObject([{ chat: true, prompt: "привет" }]);
    expect(d.of("create")[0]!.chipModel).toBeUndefined();
    expect(d.of("create")[0]!.chipConnectionId).toBeUndefined();
    defaultsActions.load(undefined);
  });

  test("with a folder picked it is a session in that folder, as before", async () => {
    const d = new FakeDaemon({ models: MODELS, sessions: [session()] });
    window.agent!.pickFolder = vi.fn(async () => "/Users/me/dev/p") as never;
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "задача" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    const [create] = d.of("create");
    expect(create).toMatchObject({ cwd: "/Users/me/dev/p", prompt: "задача" });
    expect(create!.scratch).toBeUndefined();
  });
});

describe("«Без папки» in the window", () => {
  test("POLISH-113: not in the projects tree; the «Чат» mode lists them, and a new one from there is a chat", async () => {
    useSidebarStore.setState({ mode: "projects" });
    const d = new FakeDaemon({ models: MODELS, sessions: [session(), scratch(), scratch({ id: "x2", title: "Ещё", cwd: "/s/x2", repoRoot: "/s/x2", createdAt: 3 })] });
    mount(d, <ConnectedMainWindow />);
    await settle();
    expect(screen.queryByRole("group", { name: "Без папки" })).toBeNull();
    expect([...document.querySelectorAll("[data-project]")].map((g) => g.getAttribute("aria-label"))).toEqual(["Code-Gremlin"]);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Чат" })[0]!));
    await settle();
    const list = screen.getByRole("group", { name: "Чат" });
    // Newest first; no folder id or path anywhere.
    expect([...list.querySelectorAll("[data-row-title]")].map((x) => x.textContent)).toEqual(["Ещё", "Привет"]);
    expect(screen.queryByText(/scratch/)).toBeNull();
    await act(async () => openSession("x1"));
    await settle();
    // A chat has no pill.
    expect(screen.queryByTitle("Без папки")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Новый чат" })[0]!);
    });
    await settle();
    expect(screen.queryByRole("button", { name: /Выбрать папку/ })).toBeNull();
    useSidebarStore.setState({ mode: "projects" });
  });

  test("a project session keeps its branch pill and no «Без папки»", async () => {
    const d = new FakeDaemon({ models: MODELS, sessions: [session({ branch: "agent/x", isolation: "worktree", worktree: "/w/x" })] });
    mount(d, <ConnectedMainWindow />);
    await settle();
    await act(async () => openSession("s1"));
    await settle();
    expect(screen.getByTitle("agent/x")).toBeTruthy();
    expect(screen.queryByTitle("Без папки")).toBeNull();
  });

  test("the delete dialog says its folder goes too, and confirms removing it", async () => {
    const d = new FakeDaemon({ models: MODELS, sessions: [scratch()] });
    const onConfirm = vi.fn();
    mount(d, <ConnectedDeleteDialog session={scratch()} pending={false} onConfirm={onConfirm} onCancel={() => {}} />);
    await settle();
    expect(screen.getByText("Транскрипт и папка сессии с её файлами удалятся без возможности вернуть")).toBeTruthy();
    // No worktree or branch options.
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(onConfirm).toHaveBeenCalledWith({ removeScratch: true });
  });

  test("a project session's delete does not ask to remove a scratch folder", async () => {
    const d = new FakeDaemon({ models: MODELS, sessions: [session()] });
    const onConfirm = vi.fn();
    mount(d, <ConnectedDeleteDialog session={session()} pending={false} onConfirm={onConfirm} onCancel={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(onConfirm).toHaveBeenCalledWith({});
  });
});

describe("tree", () => {
  test("sessions without a folder share one group after the projects, unless dragged", () => {
    const list = [scratch(), session(), scratch({ id: "x2", repoRoot: "/s/x2", cwd: "/s/x2", createdAt: 3 })];
    const groups = groupProjects(list, "/Users/me");
    expect(groups.map((g) => [g.root, g.scratch ?? false, g.sessions.map((s) => s.id)])).toEqual([
      ["/Users/me/dev/Code-Gremlin", false, ["s1"]],
      [SCRATCH_GROUP, true, ["x1", "x2"]],
    ]);
    expect(groupProjects(list, "/Users/me", [SCRATCH_GROUP]).map((g) => g.root)).toEqual([SCRATCH_GROUP, "/Users/me/dev/Code-Gremlin"]);
  });
});

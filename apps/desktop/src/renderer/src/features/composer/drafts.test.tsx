// Composer drafts per session (GUI-019): switching sessions keeps each one's text, the new session
// screen has its own, sending clears, a deleted session takes its draft, and the drafts come back
// after a restart from the remembered window state.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AppRoot } from "@/app/AppRoot";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { createI18n } from "@/i18n";
import type { UiPrefs } from "../../../../shared/api";
import { DRAFT_SAVE_DELAY_MS, loadDrafts, startDraftSaving, useNewSessionDraft, useSessionDrafts } from "./draft";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { resetFirstLaunchMenu } from "./NewSessionChat";
import { useQueueStore } from "./queue";

const MODELS = [{ id: "qwen3.8-27b", contextWindow: 65536 }];
const saved: UiPrefs[] = [];

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null });
  useSessionDrafts.setState({ drafts: {} });
  useQueueStore.setState({ queues: {} });
  resetFirstLaunchMenu();
  saved.length = 0;
  window.agent = {
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: (p: UiPrefs) => void saved.push(p) },
  } as never;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agent;
});

function mount(d: FakeDaemon) {
  return render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
}

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(textbox(), { target: { value: text } });
const twoSessions = () => new FakeDaemon({ sessions: [session(), session({ id: "s2", title: "Вторая" })], models: MODELS });

describe("switching sessions", () => {
  test("A -> B -> A brings A's text back, B keeps its own, the caret at the end", async () => {
    const d = twoSessions();
    mount(d);
    await settle();
    await act(async () => openSession("s1"));
    type("текст A\nвторая строка");
    await act(async () => openSession("s2"));
    expect(textbox().value).toBe("");
    type("текст B");
    await act(async () => openSession("s1"));
    expect(textbox().value).toBe("текст A\nвторая строка");
    expect(textbox().selectionStart).toBe("текст A\nвторая строка".length);
    expect(textbox().selectionEnd).toBe("текст A\nвторая строка".length);
    await act(async () => openSession("s2"));
    expect(textbox().value).toBe("текст B");
    expect(d.of("prompt")).toHaveLength(0);
  });

  test("the new session screen has its own draft", async () => {
    const d = twoSessions();
    mount(d);
    await settle();
    await act(async () => openSession("s1"));
    type("для сессии");
    await act(async () => openSession(null));
    expect(textbox().value).toBe("");
    type("новая задача");
    await act(async () => openSession("s1"));
    expect(textbox().value).toBe("для сессии");
    await act(async () => openSession(null));
    expect(textbox().value).toBe("новая задача");
  });

  test("a sent message clears the draft; a send without a connection keeps it", async () => {
    const d = twoSessions();
    mount(d);
    await settle();
    await act(async () => openSession("s1"));
    type("уйдёт");
    fireEvent.keyDown(textbox(), { key: "Enter" });
    expect(d.of("prompt")).toMatchObject([{ id: "s1", text: "уйдёт" }]);
    expect(textbox().value).toBe("");
    expect(useSessionDrafts.getState().drafts).toEqual({});
    await act(async () => openSession("s2"));
    await act(async () => openSession("s1"));
    expect(textbox().value).toBe("");

    // The socket is closing: `prompt` is refused before it leaves, the text stays.
    type("останется");
    d.closing();
    fireEvent.keyDown(textbox(), { key: "Enter" });
    expect(textbox().value).toBe("останется");
    expect(useSessionDrafts.getState().drafts).toEqual({ s1: "останется" });
  });

  test("a created session clears the new session draft", async () => {
    const d = twoSessions();
    mount(d);
    await settle();
    await act(async () => openSession("s1"));
    await act(async () => openSession(null));
    type("задача");
    fireEvent.keyDown(textbox(), { key: "Enter", metaKey: true });
    const reqId = d.of("create")[0]!.reqId;
    await d.push({ t: "created", reqId, id: "s3" });
    await d.push({ t: "session", session: session({ id: "s3" }) });
    await settle();
    expect(useNewSessionDraft.getState().text).toBe("");
    await act(async () => openSession(null));
    expect(textbox().value).toBe("");
  });

  test("a session deleted elsewhere takes its draft", async () => {
    const d = twoSessions();
    mount(d);
    await settle();
    await act(async () => openSession("s1"));
    type("пропадёт");
    await act(async () => openSession("s2"));
    type("останется");
    await d.push({ t: "sessionDeleted", id: "s1" });
    expect(useSessionDrafts.getState().drafts).toEqual({ s2: "останется" });
  });

  test("a session missing from a new init after a reconnect keeps its draft and gets it back", async () => {
    const d = twoSessions();
    mount(d);
    await settle();
    await act(async () => openSession("s2"));
    type("подожду");
    // Another daemon home or an unreadable record: s2 is not in the list, nobody deleted it.
    await d.drop({ sessions: [session()] });
    await act(async () => d.client.reconnectNow());
    await settle();
    expect(d.client.getState().connection.status).toBe("connected");
    expect(d.client.getState().sessions.map((s) => s.id)).toEqual(["s1"]);
    expect(useSessionDrafts.getState().drafts).toEqual({ s2: "подожду" });
    await d.drop({ sessions: [session(), session({ id: "s2" })] });
    await act(async () => d.client.reconnectNow());
    await settle();
    await act(async () => openSession("s2"));
    expect(textbox().value).toBe("подожду");
  });

  test("a session id that is an Object.prototype name has an empty draft, not the inherited value", async () => {
    const d = new FakeDaemon({ sessions: [session({ id: "constructor" }), session({ id: "tostring" })], models: MODELS });
    mount(d);
    await settle();
    await act(async () => openSession("constructor"));
    expect(textbox().value).toBe("");
    type("свой");
    await act(async () => openSession("tostring"));
    await act(async () => openSession("constructor"));
    expect(textbox().value).toBe("свой");
  });
});

describe("restart", () => {
  test("saves a moment after the last change, not on each keystroke; right away when the window goes", async () => {
    vi.useFakeTimers();
    const stop = startDraftSaving();
    useSessionDrafts.setState({ drafts: { s1: "a" } });
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS - 1);
    useSessionDrafts.setState({ drafts: { s1: "ab" } });
    useNewSessionDraft.setState({ text: "новая" });
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS - 1);
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(saved).toEqual([{ drafts: { newSession: "новая", sessions: { s1: "ab" } } }]);

    // `creating` and errors are not drafts.
    useNewSessionDraft.setState({ creating: true });
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    expect(saved).toHaveLength(1);

    useSessionDrafts.setState({ drafts: { s1: "abc" } });
    window.dispatchEvent(new Event("beforeunload"));
    expect(saved[1]).toEqual({ drafts: { newSession: "новая", sessions: { s1: "abc" } } });
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    expect(saved).toHaveLength(2);
    stop();
    useSessionDrafts.setState({ drafts: {} });
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    expect(saved).toHaveLength(2);
  });

  test("after a failed load of the remembered state the app does not write drafts over the saved ones", async () => {
    window.agent = { ...window.agent!, prefs: { load: async () => Promise.reject(new Error("no prefs")), save: (p: UiPrefs) => void saved.push(p) } } as never;
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <AppRoot />
      </I18nextProvider>,
    );
    await settle();
    vi.useFakeTimers();
    useNewSessionDraft.setState({ text: "новая" });
    useSessionDrafts.setState({ drafts: { s1: "a" } });
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    window.dispatchEvent(new Event("beforeunload"));
    expect(saved).toEqual([]);
  });

  test("after a good load the remembered drafts are in the stores and changes are saved", async () => {
    window.agent = {
      ...window.agent!,
      prefs: { load: async () => ({ drafts: { sessions: { s1: "был" } } }), save: (p: UiPrefs) => void saved.push(p) },
    } as never;
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <AppRoot />
      </I18nextProvider>,
    );
    await settle();
    expect(useSessionDrafts.getState().drafts).toEqual({ s1: "был" });
    useSessionDrafts.setState({ drafts: { s1: "был", s2: "новый" } });
    window.dispatchEvent(new Event("beforeunload"));
    expect(saved).toEqual([{ drafts: { sessions: { s1: "был", s2: "новый" } } }]);
  });

  test("drafts saved before a restart come back in their sessions and on the new session screen", async () => {
    const first = twoSessions();
    const view = mount(first);
    await settle();
    const stop = startDraftSaving();
    await act(async () => openSession("s1"));
    type("до перезапуска A");
    await act(async () => openSession("s2"));
    type("до перезапуска B");
    await act(async () => openSession(null));
    type("новая до перезапуска");
    window.dispatchEvent(new Event("beforeunload"));
    stop();
    view.unmount();
    const remembered = saved.at(-1)!;
    expect(remembered).toEqual({
      drafts: { newSession: "новая до перезапуска", sessions: { s1: "до перезапуска A", s2: "до перезапуска B" } },
    });

    // A new app run: empty stores, then the remembered state (AppRoot's applyPrefs).
    useNewSessionDraft.setState({ text: "", creating: false, error: null });
    useSessionDrafts.setState({ drafts: {} });
    loadDrafts(JSON.parse(JSON.stringify(remembered)).drafts);
    mount(twoSessions());
    await settle();
    expect(textbox().value).toBe("новая до перезапуска");
    await act(async () => openSession("s2"));
    expect(textbox().value).toBe("до перезапуска B");
    await act(async () => openSession("s1"));
    expect(textbox().value).toBe("до перезапуска A");
  });
});

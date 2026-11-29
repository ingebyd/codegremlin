// The composer in the app root (ConnectedMainWindow): the new session without an open session, the
// session composer with one, the project of the last open session for the next new session.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { useNewSessionDraft, useSessionDrafts } from "./draft";
import { resetFirstLaunchMenu } from "./NewSessionChat";

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null });
  useSessionDrafts.setState({ drafts: {} });
  resetFirstLaunchMenu();
});
afterEach(cleanup);

function mount(d: FakeDaemon) {
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
}

test("no sessions: first launch; an open session: its composer; a new one: in its project", async () => {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }] });
  mount(d);
  await settle();
  expect(screen.getByText("Выберите модель и опишите задачу")).toBeTruthy();

  await d.push({ t: "session", session: session({ status: "running", repoRoot: "/Users/me/dev/Code-Gremlin" }) });
  await act(async () => openSession("s1"));
  await settle();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).placeholder).toBe("↵ отправить, ⌘↵ в очередь");
  expect(screen.getByRole("button", { name: "Остановить" })).toBeTruthy();

  await act(async () => openSession(null));
  await settle();
  expect(screen.getByRole("heading", { name: "Новая сессия в Code-Gremlin" })).toBeTruthy();
});

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;

test("a draft stays with its session", async () => {
  const d = new FakeDaemon({ sessions: [session(), session({ id: "s2" })], models: [{ id: "qwen3.8-27b", contextWindow: 65536 }] });
  mount(d);
  await settle();
  await act(async () => openSession("s1"));
  fireEvent.change(textbox(), { target: { value: "для первой" } });
  await act(async () => openSession("s2"));
  expect(textbox().value).toBe("");
  fireEvent.keyDown(textbox(), { key: "Enter" });
  expect(d.of("prompt")).toHaveLength(0);
});

test("leaving the new session while it is created: no jump back, the text and a late error wait", async () => {
  const d = new FakeDaemon({ sessions: [session({ repoRoot: "/tmp/p" })], models: [{ id: "qwen3.8-27b", contextWindow: 65536 }] });
  mount(d);
  await settle();
  await act(async () => openSession("s1"));
  await act(async () => openSession(null));
  fireEvent.change(textbox(), { target: { value: "задача" } });
  fireEvent.keyDown(textbox(), { key: "Enter", metaKey: true });
  const reqId = d.of("create")[0]!.reqId;
  await act(async () => openSession("s1"));
  await d.push({ t: "error", reqId, code: "llm_unreachable", params: { url: "x" } });
  await settle();
  await act(async () => openSession(null));
  expect(textbox().value).toBe("задача");
  expect(screen.getByText("Сервер модели не отвечает")).toBeTruthy();

  fireEvent.keyDown(textbox(), { key: "Enter", metaKey: true });
  const reqId2 = d.of("create")[1]!.reqId;
  await act(async () => openSession("s1"));
  await d.push({ t: "created", reqId: reqId2, id: "new" });
  await d.push({ t: "session", session: session({ id: "new", repoRoot: "/tmp/p" }) });
  await settle();
  expect(useOpenSessionStore.getState().openSessionId).toBe("s1");
});

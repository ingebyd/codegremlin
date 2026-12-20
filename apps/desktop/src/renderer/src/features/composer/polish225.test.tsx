// POLISH-225: a message sent from the composer shows in the transcript at once, also while a cold model loads and the
// daemon has not put it in the transcript yet; the daemon's own copy takes its place without a second row; a refused
// prompt takes it out and brings the text back to the draft; its pictures show at once; queued messages stay in the
// queue bar until they are sent.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { ChatMessage, SessionMeta, SessionStatus } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Transcript } from "@/features/transcript/Transcript";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { useAttachmentsStore } from "./attachments";
import { useNewSessionDraft, useSessionDrafts } from "./draft";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { useQueueStore } from "./queue";
import { QueueDispatcher } from "./QueueDispatcher";
import { NewSessionChat } from "./NewSessionChat";
import { matchSent, stopSession, trackSent, useSentStore } from "./sent";
import { SessionComposer } from "./SessionComposer";

const ru = createI18n("ru");
const MODEL = { connectionId: "local", modelId: "qwen3.8-27b" };
const png = (name = "image.png") => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: "image/png" });
const PNG_DATA = "iVBORw0KGgo=";
const earlier: ChatMessage = { role: "user", text: "раньше", timestamp: 1 };

beforeEach(() => {
  useQueueStore.setState({ queues: {} });
  useSessionDrafts.setState({ drafts: {} });
  useAttachmentsStore.setState({ newSession: [], sessions: {} });
  useSentStore.setState({ sent: {}, claims: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

async function setup(status: SessionStatus = "done", messages: ChatMessage[] = [earlier], others: SessionMeta[] = [], protocolVersion?: number) {
  vi.stubGlobal("ResizeObserver", undefined);
  window.agent = { prefs: { save: vi.fn() } } as unknown as AgentApi;
  const d = new FakeDaemon({ sessions: [session({ status }), ...others], models: [{ id: "qwen3.8-27b", contextWindow: 32_768, capabilities: { vision: true } }], messages: { s1: messages }, ...(protocolVersion === undefined ? {} : { protocolVersion }) });
  d.client.start();
  render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <QueueDispatcher />
        <div data-testid="transcript">
          <Transcript sessionId="s1" />
        </div>
        <SessionComposer sessionId="s1" />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open("s1");
  });
  await settle();
  return d;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

const textarea = () => document.querySelector("textarea")!;
const type = (text: string) => fireEvent.change(textarea(), { target: { value: text } });
const send = () => fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
const transcriptText = () => screen.getByTestId("transcript").textContent ?? "";
/** How many times `text` shows in the transcript. */
const count = (text: string) => transcriptText().split(text).length - 1;
const reqIdOf = (p: unknown) => (p as { reqId: string }).reqId;
const loadRow = () => document.querySelector<HTMLElement>("[data-model-load]");

test("a cold model: the message shows at once, before the load row; the daemon's copy later takes its place, once", async () => {
  const d = await setup();
  type("сделай ревью");
  send();
  // At once: nothing came back from the daemon yet.
  expect(d.of("prompt")).toHaveLength(1);
  expect(count("сделай ревью")).toBe(1);
  expect(textarea().value).toBe("");
  // The daemon queues the turn and loads the model: the message stays, the load row comes after it.
  await d.push({ t: "session", session: session({ status: "running" }) });
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since: Date.now() });
  expect(count("сделай ревью")).toBe(1);
  const row = loadRow()!;
  const bubble = screen.getByText("сделай ревью");
  expect(bubble.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Seconds later the load ends and the daemon puts its copy in the transcript: one row still.
  await act(() => new Promise((r) => setTimeout(r, 20)));
  await d.push({ t: "modelLoad", ...MODEL, status: "done" });
  await d.push({ t: "message", id: "s1", message: { role: "user", text: "сделай ревью", timestamp: Date.now() } });
  expect(count("сделай ревью")).toBe(1);
  expect(useSentStore.getState().sent).toEqual({});
  // The reply and the turn's end change nothing.
  await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "Готово", thinking: "", toolCalls: [], timestamp: Date.now() } });
  await d.push({ t: "session", session: session({ status: "done" }) });
  expect(count("сделай ревью")).toBe(1);
  expect(transcriptText()).toContain("Готово");
});

test("an earlier message with the same text is not taken for the daemon's copy", async () => {
  const d = await setup("done", [{ role: "user", text: "ещё", timestamp: Date.now() - 60_000 }]);
  type("ещё");
  send();
  expect(count("ещё")).toBe(2);
  await d.push({ t: "session", session: session({ status: "running" }) });
  expect(count("ещё")).toBe(2);
  await d.push({ t: "message", id: "s1", message: { role: "user", text: "ещё", timestamp: Date.now() } });
  expect(count("ещё")).toBe(2);
});

test("two equal messages sent one after another take a copy each", () => {
  const sent = [
    { id: 1, text: "да", sentAt: 1000, followUp: false },
    { id: 2, text: "да", sentAt: 1001, followUp: false },
  ];
  const t = { sessionId: "s1", status: "ready" as const, messages: [{ role: "user" as const, text: "да", timestamp: 1002 }], streaming: null, toolCalls: {} };
  // One copy: one of the two still shows (the newest send takes the newest copy).
  const one = matchSent(sent, t);
  expect(one.size).toBe(1);
  // A copy matched before is not taken again.
  expect(matchSent(sent.filter((m) => !one.has(m.id)), t, [...one.values()]).size).toBe(0);
  const both = matchSent(sent, { ...t, messages: [...t.messages, { role: "user" as const, text: "да", timestamp: 1003 }] });
  expect([...both.keys()].sort()).toEqual([1, 2]);
});

test("a refused prompt: the message goes from the transcript and its text comes back to the draft", async () => {
  const d = await setup();
  type("не пройдёт");
  send();
  expect(count("не пройдёт")).toBe(1);
  type("набрано после");
  const [p] = d.of("prompt");
  await d.push({ t: "error", reqId: reqIdOf(p), code: "unknown_session", params: { id: "s1" } });
  await flush();
  expect(count("не пройдёт")).toBe(0);
  expect(textarea().value).toBe("не пройдёт\nнабрано после");
  expect(useSentStore.getState().sent).toEqual({});
});

test("its pictures show at once, from their own data, with no read from the daemon", async () => {
  const d = await setup();
  fireEvent.paste(textarea(), { clipboardData: { files: [png("shot.png")] } });
  await flush();
  type("смотри");
  send();
  expect(count("смотри")).toBe(1);
  const img = screen.getByRole("img", { name: "Картинка shot.png" });
  expect(img.getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
  expect(d.of("image.read")).toHaveLength(0);
  // The daemon's copy (its own name for the picture) takes its place: one message, one picture.
  await d.push({ t: "session", session: session({ status: "running" }) });
  await d.push({
    t: "message",
    id: "s1",
    message: { role: "user", text: "смотри", timestamp: Date.now(), images: [{ name: "shot-1.png", mimeType: "image/png", bytes: 8, data: PNG_DATA }] },
  });
  expect(count("смотри")).toBe(1);
  expect(screen.getAllByRole("img", { name: /^Картинка / })).toHaveLength(1);
});

test("a picture alone, with no text, shows at once too", async () => {
  await setup();
  fireEvent.paste(textarea(), { clipboardData: { files: [png("only.png")] } });
  await flush();
  send();
  expect(screen.getByRole("img", { name: "Картинка only.png" })).not.toBeNull();
});

test("the link drops before the daemon's copy came: the message goes (the snapshot after the reconnect has it)", async () => {
  const d = await setup();
  type("потеряется?");
  send();
  expect(count("потеряется?")).toBe(1);
  await d.drop({});
  expect(useSentStore.getState().sent).toEqual({});
});

test("the turn ended while the transcript of another session was open: the message is no longer drawn", async () => {
  const d = await setup("done", [earlier], [session({ id: "s2" })]);
  type("и всё");
  send();
  await act(async () => {
    await d.client.open("s2");
  });
  await settle();
  await d.push({ t: "session", session: session({ status: "running" }) });
  expect(useSentStore.getState().sent.s1).toHaveLength(1);
  await d.push({ t: "session", session: session({ status: "stopped" }) });
  expect(useSentStore.getState().sent).toEqual({});
});

test("codex round 1: a stop not yet settled at the send ends the old turn; the message stays until its own copy", async () => {
  const d = await setup("running");
  fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
  type("лучше так");
  fireEvent.keyDown(textarea(), { key: "Enter" });
  expect(d.of("prompt")).toHaveLength(1);
  expect(count("лучше так")).toBe(1);
  // The old turn reports its stop, then the new one is queued and loads the model.
  await d.push({ t: "session", session: session({ status: "stopped" }) });
  expect(count("лучше так")).toBe(1);
  await d.push({ t: "session", session: session({ status: "queued" }) });
  await d.push({ t: "session", session: session({ status: "running" }) });
  expect(count("лучше так")).toBe(1);
  await d.push({ t: "message", id: "s1", message: { role: "user", text: "лучше так", timestamp: Date.now() } });
  expect(count("лучше так")).toBe(1);
  expect(useSentStore.getState().sent).toEqual({});
});

test("codex round 1: a copy the transcript already had at the send is not taken, however close in time", async () => {
  const d = await setup("done", [{ role: "user", text: "дальше", timestamp: Date.now() }]);
  type("дальше");
  send();
  expect(count("дальше")).toBe(2);
  await d.push({ t: "session", session: session({ status: "running" }) });
  expect(count("дальше")).toBe(2);
  await d.push({ t: "message", id: "s1", message: { role: "user", text: "дальше", timestamp: Date.now() } });
  expect(count("дальше")).toBe(2);
  expect(useSentStore.getState().sent).toEqual({});
});

test("codex round 1: pictures alone, the second one's copy first: each copy goes to its own message by the data", () => {
  const pic = (data: string) => ({ name: "image.png", mimeType: "image/png", data });
  const sent = [
    { id: 1, text: "", images: [pic("AAAA")], sentAt: 1000, followUp: false },
    { id: 2, text: "", images: [pic("BBBB")], sentAt: 1001, followUp: true },
  ];
  const copy = (data: string, timestamp: number) => ({ role: "user" as const, text: "", timestamp, images: [{ name: "image-1.png", mimeType: "image/png", bytes: 3, data }] });
  const t = { sessionId: "s1", status: "ready" as const, messages: [], waiting: [copy("BBBB", 1003)], streaming: null, toolCalls: {} };
  expect([...matchSent(sent, t).entries()]).toEqual([[2, expect.any(String)]]);
  // A snapshot over its budget sends a picture without data: the count tells then.
  const bare = { ...t, waiting: [{ ...copy("", 1003), images: [{ name: "image-1.png", mimeType: "image/png", bytes: 3 }] }] };
  expect(matchSent(sent, bare).size).toBe(1);
});

test("codex round 1: the first message of a new session shows at once while its model loads", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  window.agent = { prefs: { save: vi.fn() }, homeDir: "/Users/me" } as unknown as AgentApi;
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  const d = new FakeDaemon({ sessions: [session({ id: "s1" })], models: [{ id: "qwen3.8-27b", contextWindow: 32_768 }] });
  render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <NewSessionChat chat onCreated={(id) => void d.client.open(id).catch(() => {})} />
        <div data-testid="transcript">
          <Transcript sessionId="new" />
        </div>
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  type("первая задача");
  send();
  expect(d.of("create")).toMatchObject([{ t: "create", prompt: "первая задача" }]);
  await d.push({ t: "created", reqId: d.of("create")[0]!.reqId, id: "new" });
  await d.push({ t: "session", session: session({ id: "new", status: "running", chat: true }) });
  await settle();
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since: Date.now() });
  expect(count("первая задача")).toBe(1);
  expect(loadRow()).not.toBeNull();
  await d.push({ t: "message", id: "new", message: { role: "user", text: "первая задача", timestamp: Date.now() } });
  expect(count("первая задача")).toBe(1);
  expect(useSentStore.getState().sent).toEqual({});
});

test("a message sent while a turn runs shows as waiting at once; the daemon's waiting copy takes its place", async () => {
  const d = await setup("running");
  type("а ещё вот");
  fireEvent.keyDown(textarea(), { key: "Enter" });
  expect(d.of("prompt")).toHaveLength(1);
  expect(document.querySelectorAll("[data-waiting]")).toHaveLength(1);
  expect(count("а ещё вот")).toBe(1);
  await d.push({ t: "waiting", id: "s1", messages: [{ role: "user", text: "а ещё вот", timestamp: Date.now() }] });
  expect(document.querySelectorAll("[data-waiting]")).toHaveLength(1);
  expect(count("а ещё вот")).toBe(1);
  // The agent takes it: an ordinary message, once.
  await d.push({ t: "message", id: "s1", message: { role: "user", text: "а ещё вот", timestamp: Date.now() } });
  await d.push({ t: "waiting", id: "s1", messages: [] });
  expect(document.querySelectorAll("[data-waiting]")).toHaveLength(0);
  expect(count("а ещё вот")).toBe(1);
});

test("a queued message (⌘↵) stays in the queue bar, not in the transcript, until the queue sends it", async () => {
  const d = await setup("running");
  type("в очередь");
  fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
  expect(useQueueStore.getState().queues.s1).toHaveLength(1);
  expect(count("в очередь")).toBe(0);
  // The turn ends: the queue sends it, and it shows as before, from the daemon.
  await d.push({ t: "session", session: session({ status: "done" }) });
  expect(d.of("prompt")).toHaveLength(1);
  expect(useSentStore.getState().sent).toEqual({});
  expect(count("в очередь")).toBe(0);
});

describe("codex round 2", () => {
  test("the same text again during a cold load: the second one's waiting copy comes first, the first one's later; two rows", () => {
    const sent = [
      { id: 1, text: "ещё раз", sentAt: 1_000, followUp: false },
      { id: 2, text: "ещё раз", sentAt: 6_000, followUp: true },
    ];
    const waiting = { role: "user" as const, text: "ещё раз", timestamp: 6_001 };
    const t = { sessionId: "s1", status: "ready" as const, messages: [], waiting: [waiting], streaming: null, toolCalls: {} };
    const first = matchSent(sent, t);
    expect([...first.keys()]).toEqual([2]);
    // The first prompt's own copy comes once its turn starts: it takes that one.
    const later = { ...t, messages: [{ role: "user" as const, text: "ещё раз", timestamp: 1_001 }] };
    expect(matchSent(sent.slice(0, 1), later, [...first.values()]).get(1)).toBeDefined();
  });


  test("with another session open, the stop of the turn before does not take out the message sent after it", async () => {
    const d = await setup("running", [earlier], [session({ id: "s2" })]);
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    type("вместо этого");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await act(async () => {
      await d.client.open("s2");
    });
    await settle();
    await d.push({ t: "session", session: session({ status: "stopped" }) });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    // Its own turn: queued, run and over; the session's snapshot has the message then.
    await d.push({ t: "session", session: session({ status: "queued" }) });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(useSentStore.getState().sent).toEqual({});
  });

  test("claims go once no message of the session waits", async () => {
    const d = await setup();
    type("раз");
    send();
    await d.push({ t: "message", id: "s1", message: { role: "user", text: "раз", timestamp: Date.now() } });
    expect(useSentStore.getState()).toEqual({ sent: {}, claims: {} });
  });
});

describe("REL-228", () => {
  test("a second stop before the first settled: the message stays until the daemon's copy (kept without a reply)", async () => {
    const d = await setup("running");
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    type("передумал");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(count("передумал")).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    expect(d.of("abort")).toHaveLength(2);
    expect(count("передумал")).toBe(1);
    await d.push({ t: "waiting", id: "s1", messages: [{ role: "user", text: "передумал", timestamp: Date.now() }] });
    await d.push({ t: "message", id: "s1", message: { role: "user", text: "передумал", timestamp: Date.now() } });
    await d.push({ t: "waiting", id: "s1", messages: [] });
    await d.push({ t: "session", session: session({ status: "stopped" }) });
    expect(count("передумал")).toBe(1);
    expect(useSentStore.getState().sent).toEqual({});
  });

  test("another client stops the turn the message waited for: the daemon's copy, kept without a reply, takes its place", async () => {
    const d = await setup("running");
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    type("вместо");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(count("вместо")).toBe(1);
    // The other client's stop is not seen here: only the daemon's copy and the turn's end.
    await d.push({ t: "message", id: "s1", message: { role: "user", text: "вместо", timestamp: Date.now() } });
    await d.push({ t: "session", session: session({ status: "stopped" }) });
    expect(d.of("abort")).toHaveLength(1);
    expect(count("вместо")).toBe(1);
    expect(useSentStore.getState()).toEqual({ sent: {}, claims: {} });
  });

  test("a switch to another session while the model loads: the turn's end takes the message out", async () => {
    const d = await setup("done", [earlier], [session({ id: "s2" })]);
    type("пока грузится");
    send();
    // The turn starts with this transcript open: the cold model loads, the daemon's copy has not come yet.
    await d.push({ t: "session", session: session({ status: "queued" }) });
    await d.push({ t: "session", session: session({ status: "running" }) });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    await act(async () => {
      await d.client.open("s2");
    });
    await settle();
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    // The turn ends while s2 is open: the copy is in the snapshot s1 gets when it opens again.
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(useSentStore.getState()).toEqual({ sent: {}, claims: {} });
  });

  test("the session's own transcript open: the turn's end alone does not take the message out", async () => {
    const d = await setup();
    type("жду копию");
    send();
    await d.push({ t: "session", session: session({ status: "running" }) });
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    await d.push({ t: "message", id: "s1", message: { role: "user", text: "жду копию", timestamp: Date.now() } });
    expect(useSentStore.getState().sent).toEqual({});
  });

  test("two equal prompts stamped in the same millisecond take a copy each", () => {
    const sent = [
      { id: 1, text: "да", sentAt: 1_000, followUp: true },
      { id: 2, text: "да", sentAt: 1_000, followUp: true },
    ];
    const copy = { role: "user" as const, text: "да", timestamp: 1_001 };
    const t = { sessionId: "s1", status: "ready" as const, messages: [], waiting: [copy, { ...copy }], streaming: null, toolCalls: {} };
    expect([...matchSent(sent, t).keys()].sort()).toEqual([1, 2]);
    // Pictures alone, as many in each: the same.
    const pic = { name: "image.png", mimeType: "image/png" };
    const pics = sent.map((m) => ({ ...m, text: "", images: [{ ...pic, data: "AAAA" }] }));
    const bare = { ...copy, text: "", images: [{ ...pic, bytes: 3 }] };
    expect(matchSent(pics, { ...t, waiting: [], messages: [bare, { ...bare }] }).size).toBe(2);
  });

  test("codex round 1: equal prompts of one millisecond, one taken by the agent and one still waiting, are two copies", () => {
    const sent = [
      { id: 1, text: "ещё", sentAt: 1_000, followUp: true },
      { id: 2, text: "ещё", sentAt: 1_000, followUp: true },
    ];
    const copy = { role: "user" as const, text: "ещё", timestamp: 1_001 };
    const t = { sessionId: "s1", status: "ready" as const, messages: [copy], waiting: [{ ...copy }], streaming: null, toolCalls: {} };
    expect(matchSent(sent, t).size).toBe(2);
  });

  test("codex round 2: a second stop from the sidebar with another session open takes the message out at once", async () => {
    const d = await setup("running", [earlier], [session({ id: "s2" })]);
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    type("вместо этого");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await act(async () => {
      await d.client.open("s2");
    });
    await settle();
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    act(() => stopSession(d.client, "s1"));
    expect(d.of("abort")).toHaveLength(2);
    expect(useSentStore.getState()).toEqual({ sent: {}, claims: {} });
  });

  test("codex round 2: pictures alone of one millisecond, the second one waiting first: each takes its own copy later", () => {
    const pic = (data: string) => ({ name: "image.png", mimeType: "image/png", data });
    const sent = [
      { id: 1, text: "", images: [pic("AAAA")], sentAt: 1_000, followUp: false },
      { id: 2, text: "", images: [pic("BBBB")], sentAt: 1_000, followUp: true },
    ];
    const copy = (name: string, data: string) => ({ role: "user" as const, text: "", timestamp: 1_001, images: [{ name, mimeType: "image/png", bytes: 3, data }] });
    const t = { sessionId: "s1", status: "ready" as const, messages: [], waiting: [copy("image-2.png", "BBBB")], streaming: null, toolCalls: {} };
    const first = matchSent(sent, t);
    expect([...first.keys()]).toEqual([2]);
    const later = { ...t, waiting: [], messages: [copy("image-1.png", "AAAA"), copy("image-2.png", "BBBB")] };
    expect(matchSent(sent.slice(0, 1), later, [...first.values()]).get(1)).toBeDefined();
  });

  test("codex round 1: an older daemon drops the prompt on a second stop: the stop takes the message out here", async () => {
    const d = await setup("running", [earlier], [], 53);
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    type("передумал");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(count("передумал")).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    expect(d.of("abort")).toHaveLength(2);
    expect(count("передумал")).toBe(0);
    expect(useSentStore.getState()).toEqual({ sent: {}, claims: {} });
  });
});

describe("REL-242: a waiting message another client takes back", () => {
  test("with another session open here: the sender's row goes; of two equal ones, one", async () => {
    const d = await setup("running", [earlier], [session({ id: "s2", title: "Other" })]);
    type("лишнее");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    type("лишнее");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    // Before the daemon's waiting copies came here the user opened another session.
    await act(async () => {
      await d.client.open("s2");
    });
    const copy = (timestamp: number, waitingId: string): ChatMessage => ({ role: "user", text: "лишнее", timestamp, waitingId });
    const [first, second] = [copy(Date.now(), "w1"), copy(Date.now() + 1, "w2")];
    await d.push({ t: "waiting", id: "s1", messages: [first, second] });
    expect(useSentStore.getState().sent.s1).toHaveLength(2);
    await d.push({ t: "waiting", id: "s1", messages: [second], removed: first });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    await d.push({ t: "waiting", id: "s1", messages: [], removed: second });
    expect(useSentStore.getState().sent.s1).toBeUndefined();
    await act(async () => {
      await d.client.open("s1");
    });
    await flush();
    expect(count("лишнее")).toBe(0);
  });

  test("REL-253: of two equal sends, the copy of the first is taken back before the second's came: the second stays", async () => {
    const d = await setup("running", [earlier]);
    type("дважды");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    type("дважды");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await flush();
    const first: ChatMessage = { role: "user", text: "дважды", timestamp: Date.now(), waitingId: "w1" };
    await d.push({ t: "waiting", id: "s1", messages: [first] });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    await d.push({ t: "waiting", id: "s1", messages: [], removed: first });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
    expect(count("дважды")).toBe(1);
    // The second one's copy comes: it stands for the message drawn here, not another row.
    const second: ChatMessage = { role: "user", text: "дважды", timestamp: Date.now() + 1, waitingId: "w2" };
    await d.push({ t: "waiting", id: "s1", messages: [second] });
    expect(useSentStore.getState().sent.s1).toBeUndefined();
    expect(count("дважды")).toBe(1);
  });

  test("an equal message that waited before the send is taken back: the new one stays (codex round 1)", async () => {
    const d = await setup("running", [earlier], [session({ id: "s2", title: "Other" })]);
    const old: ChatMessage = { role: "user", text: "ещё раз", timestamp: Date.now(), waitingId: "w1" };
    await d.push({ t: "waiting", id: "s1", messages: [old] });
    type("ещё раз");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await flush();
    await d.push({ t: "waiting", id: "s1", messages: [], removed: old });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
  });

  test("of two sends with the same words the removed one goes: by its pictures' sizes, then by time (codex round 2)", async () => {
    const d = await setup("running", [earlier], [session({ id: "s2", title: "Other" })]);
    await act(async () => {
      await d.client.open("s2");
    });
    const picture = (data: string) => [{ name: "a.png", mimeType: "image/png", data }];
    const now = Date.now();
    const send = (sentAt: number, data?: string) => act(() => trackSent(d.client, "s1", "вот", data ? picture(data) : [], { reqId: null, sentAt, followUp: true }));
    const removed = (timestamp: number, bytes?: number): ChatMessage => ({ role: "user", text: "вот", timestamp, ...(bytes ? { images: [{ name: "a.png", mimeType: "image/png", bytes }] } : {}) });
    const left = () => useSentStore.getState().sent.s1;
    // Both reached the daemon after the second send.
    send(now - 500, "AAAA");
    send(now - 400, "BBBBBBA=");
    await d.push({ t: "waiting", id: "s1", messages: [], removed: removed(now, 3) });
    expect(left()?.map((m) => m.images?.[0]?.data)).toEqual(["BBBBBBA="]);
    await d.push({ t: "waiting", id: "s1", messages: [], removed: removed(now, 5) });
    expect(left()).toBeUndefined();
    send(now - 500);
    send(now - 100);
    await d.push({ t: "waiting", id: "s1", messages: [], removed: removed(now - 450) });
    expect(left()?.map((m) => m.sentAt)).toEqual([now - 100]);
  });

  test("a removal from before the send, or of another message, takes nothing out", async () => {
    const d = await setup("running", [earlier], [session({ id: "s2", title: "Other" })]);
    await d.push({ t: "waiting", id: "s1", messages: [], removed: { role: "user", text: "лишнее", timestamp: Date.now() } });
    type("лишнее");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await act(async () => {
      await d.client.open("s2");
    });
    await d.push({ t: "waiting", id: "s1", messages: [], removed: { role: "user", text: "другое", timestamp: Date.now() } });
    expect(useSentStore.getState().sent.s1).toHaveLength(1);
  });
});

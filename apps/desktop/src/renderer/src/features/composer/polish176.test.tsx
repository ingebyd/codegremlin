// POLISH-176: pictures in messages. ⌘V of an image, a drop onto the box and «+» put a chip with a thumbnail over the
// text; «×» removes it; a model without vision marks the chip; the message carries the pictures (with the queue and the
// drafts too); the transcript shows a user message's pictures as thumbnails, a click opens one large.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import type { ChatMessage, ModelInfo, SessionStatus } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { UserMessage } from "@/features/transcript/TranscriptView";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { draftImagesSnapshot, fitSize, loadDraftImages, useAttachmentsStore } from "./attachments";
import { useSessionDrafts } from "./draft";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { useQueueStore } from "./queue";
import { QueueDispatcher } from "./QueueDispatcher";
import { retryImages } from "./send";
import { SessionComposer } from "./SessionComposer";
import { NewSessionChat } from "./NewSessionChat";
import { useNewSessionDraft } from "./draft";

const ru = createI18n("ru");

/** A PNG file of a few bytes: jsdom does not decode pictures, so it goes as it is. */
const png = (name = "image.png") => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: "image/png" });
const PNG_DATA = "iVBORw0KGgo=";

beforeEach(() => {
  useQueueStore.setState({ queues: {} });
  useSessionDrafts.setState({ drafts: {} });
  useAttachmentsStore.setState({ newSession: [], sessions: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

const model = (vision?: boolean): ModelInfo => ({ id: "qwen3.8-27b", contextWindow: 32_768, ...(vision === undefined ? {} : { capabilities: { vision } }) });

async function setup({ status = "done" as SessionStatus, vision = true as boolean | undefined, protocolVersion = undefined as number | undefined } = {}) {
  vi.stubGlobal("ResizeObserver", undefined);
  window.agent = { prefs: { save: vi.fn() } } as unknown as AgentApi;
  const d = new FakeDaemon({
    sessions: [session({ id: "s1", status }), session({ id: "s2" })],
    models: [model(vision)],
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
  });
  const ui = (id: string): ReactNode => (
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <QueueDispatcher />
        <SessionComposer sessionId={id} />
      </DaemonProvider>
    </I18nextProvider>
  );
  const r = render(ui("s1"));
  await settle();
  return { d, r, ui };
}

/** Lets the file reads finish (FileReader is async in jsdom). */
async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

const textarea = () => document.querySelector("textarea")!;
const chips = () => screen.queryAllByTestId("composer-image-chip");
/** The names of the draft's pictures (the thumbnail carries no text, POLISH-180). */
const chipNames = () => chips().map((c) => c.dataset.name);
const send = () => fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

describe("adding pictures", () => {
  test("⌘V of an image adds a chip with a thumbnail; the message carries the picture and the chip goes", async () => {
    const { d } = await setup();
    fireEvent.paste(textarea(), { clipboardData: { files: [png()] } });
    await flush();
    expect(chips()).toHaveLength(1);
    expect(screen.getByRole("img", { name: "Картинка image.png" }).getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
    // A picture alone may be sent: no text needed.
    send();
    expect(d.of("prompt")).toMatchObject([{ t: "prompt", id: "s1", text: "", images: [{ name: "image.png", mimeType: "image/png", data: PNG_DATA }] }]);
    expect(chips()).toHaveLength(0);
  });

  test("a paste of text is left to the box", async () => {
    await setup();
    const ev = fireEvent.paste(textarea(), { clipboardData: { files: [] } });
    expect(ev).toBe(true);
    await flush();
    expect(chips()).toHaveLength(0);
  });

  test("a drop onto the box adds the pictures; another file is refused with a line", async () => {
    await setup();
    const frame = screen.getByTestId("composer-frame");
    fireEvent.dragEnter(frame, { dataTransfer: { types: ["Files"], files: [] } });
    expect(frame.className).toContain("dropTarget");
    fireEvent.drop(frame, { dataTransfer: { types: ["Files"], files: [png("shot.png"), new File(["x"], "notes.txt", { type: "text/plain" })] } });
    await flush();
    expect(frame.className).not.toContain("dropTarget");
    expect(chipNames()).toEqual(["shot.png"]);
    expect(screen.getByRole("alert").textContent).toBe("Можно прикрепить только картинки PNG, JPEG, GIF или WebP");
  });

  test("«+» opens the picker; the picked pictures become chips; «×» removes one", async () => {
    await setup();
    const input = screen.getByTestId("composer-image-input") as HTMLInputElement;
    const click = vi.spyOn(input, "click");
    fireEvent.click(screen.getByRole("button", { name: "Прикрепить картинку" }));
    expect(click).toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [png("a.png"), png("b.png")] } });
    await flush();
    expect(chipNames()).toEqual(["a.png", "b.png"]);
    fireEvent.click(screen.getByRole("button", { name: "Убрать картинку a.png" }));
    expect(chipNames()).toEqual(["b.png"]);
  });

  test("at most four pictures a message", async () => {
    await setup();
    const input = screen.getByTestId("composer-image-input");
    fireEvent.change(input, { target: { files: [png("1.png"), png("2.png"), png("3.png"), png("4.png"), png("5.png")] } });
    await flush();
    expect(chips()).toHaveLength(4);
    expect(screen.getByRole("alert").textContent).toBe("В сообщении не больше 4 картинок");
  });

  test("a model without vision marks each chip; the message is still sent", async () => {
    const { d } = await setup({ vision: false });
    fireEvent.paste(textarea(), { clipboardData: { files: [png()] } });
    await flush();
    expect(within(chips()[0]!).getByRole("img", { name: "Модель не видит картинки" })).toBeTruthy();
    fireEvent.change(textarea(), { target: { value: "что тут?" } });
    send();
    expect(d.of("prompt")[0]).toMatchObject({ text: "что тут?", images: [{ name: "image.png" }] });
  });

  test("a model that sees images, or one not known, has no mark", async () => {
    await setup({ vision: true });
    fireEvent.paste(textarea(), { clipboardData: { files: [png()] } });
    await flush();
    expect(screen.queryByTestId("composer-image-no-vision")).toBeNull();
  });

  test("an older daemon: no «+», a pasted picture is refused", async () => {
    await setup({ protocolVersion: 41 });
    expect(screen.queryByRole("button", { name: "Прикрепить картинку" })).toBeNull();
    fireEvent.paste(textarea(), { clipboardData: { files: [png()] } });
    await flush();
    expect(chips()).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toBe("Демон старой версии не принимает картинки");
  });
});

describe("queue and drafts", () => {
  test("⌘↵ during a turn queues the pictures with the text; they go after the turn", async () => {
    const { d } = await setup({ status: "running" });
    fireEvent.paste(textarea(), { clipboardData: { files: [png()] } });
    await flush();
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    expect(chips()).toHaveLength(0);
    expect(useQueueStore.getState().queues.s1).toMatchObject([{ text: "", images: [{ name: "image.png" }] }]);
    // The bar names the pictures of a message without text.
    expect(screen.getByRole("status").textContent).toContain("1 картинка");
    await d.push({ t: "session", session: session({ id: "s1", status: "done" }) });
    expect(d.of("prompt")).toMatchObject([{ t: "prompt", id: "s1", text: "", images: [{ name: "image.png", mimeType: "image/png", data: PNG_DATA }] }]);
  });

  test("«Изменить» brings a queued message's pictures back into the draft", async () => {
    await setup({ status: "running" });
    fireEvent.paste(textarea(), { clipboardData: { files: [png("q.png")] } });
    await flush();
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    expect(chipNames()).toEqual(["q.png"]);
    expect(useQueueStore.getState().queues.s1).toEqual([]);
  });

  test("each session keeps its own pictures; they are saved with the drafts and come back", async () => {
    const { r, ui } = await setup();
    fireEvent.paste(textarea(), { clipboardData: { files: [png("one.png")] } });
    await flush();
    r.rerender(ui("s2"));
    await settle();
    expect(chips()).toHaveLength(0);
    r.rerender(ui("s1"));
    await settle();
    expect(chipNames()).toEqual(["one.png"]);
    const saved = draftImagesSnapshot();
    expect(saved).toEqual({ sessions: { s1: [{ name: "one.png", mimeType: "image/png", data: PNG_DATA }] } });
    useAttachmentsStore.setState({ newSession: [], sessions: {} });
    loadDraftImages(saved);
    r.rerender(ui("s1"));
    await settle();
    expect(chipNames()).toEqual(["one.png"]);
  });
});

describe("new session", () => {
  test("the first message may be a picture alone: create carries it, the draft's pictures go with the text", async () => {
    window.agent = { prefs: { save: vi.fn() }, homeDir: "/Users/me" } as unknown as AgentApi;
    useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })], models: [model(false)] });
    render(
      <I18nextProvider i18n={ru}>
        <DaemonProvider client={d.client}>
          <NewSessionChat chat onCreated={() => {}} />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    const start = screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.drop(screen.getByTestId("composer-frame"), { dataTransfer: { types: ["Files"], files: [png("first.png")] } });
    await flush();
    // The last session's model does not see images: the chip says so.
    expect(within(chips()[0]!).getByRole("img", { name: "Модель не видит картинки" })).toBeTruthy();
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    expect(d.of("create")).toMatchObject([{ t: "create", chat: true, prompt: "", images: [{ name: "first.png", mimeType: "image/png", data: PNG_DATA }] }]);
    await d.push({ t: "created", reqId: d.of("create")[0]!.reqId, id: "new" });
    await d.push({ t: "session", session: session({ id: "new", status: "queued", chat: true }) });
    await flush();
    expect(useAttachmentsStore.getState().newSession).toEqual([]);
  });
});

describe("transcript", () => {
  const images: Extract<ChatMessage, { role: "user" }>["images"] = [{ name: "shot.png", mimeType: "image/png", bytes: 8, data: PNG_DATA }];

  test("a user message shows its pictures as thumbnails; a click opens one large, Escape closes it", async () => {
    render(
      <I18nextProvider i18n={ru}>
        <DaemonProvider client={new FakeDaemon().client}>
          <UserMessage text="вот" images={images} />
        </DaemonProvider>
      </I18nextProvider>,
    );
    const thumb = screen.getByRole("img", { name: "Картинка shot.png" });
    expect(thumb.getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
    expect(screen.getByText("вот")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Открыть картинку shot.png" }));
    const dialog = screen.getByRole("dialog", { name: "shot.png" });
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a picture sent without data is read from the daemon", async () => {
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
    render(
      <I18nextProvider i18n={ru}>
        <DaemonProvider client={d.client}>
          <UserMessage text="" images={[{ name: "old.png", mimeType: "image/png", bytes: 8 }]} />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    await act(async () => {
      await d.client.open("s1");
    });
    await settle();
    const [read] = d.of("image.read");
    expect(read).toMatchObject({ id: "s1", name: "old.png" });
    await d.push({ t: "image", reqId: read!.reqId, id: "s1", name: "old.png", mimeType: "image/png", data: PNG_DATA });
    await flush();
    expect(screen.getByRole("img", { name: "Картинка old.png" }).getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
  });
});

describe("codex round 1", () => {
  test("a picture the daemon refuses comes back into the draft with its text, before what was typed since", async () => {
    const { d } = await setup();
    fireEvent.paste(textarea(), { clipboardData: { files: [png("r.png")] } });
    await flush();
    fireEvent.change(textarea(), { target: { value: "смотри" } });
    send();
    expect(chips()).toHaveLength(0);
    fireEvent.change(textarea(), { target: { value: "ещё" } });
    const [p] = d.of("prompt");
    await d.push({ t: "error", reqId: (p as unknown as { reqId: string }).reqId, code: "image_failed", params: { path: "/x" } });
    await flush();
    expect(chipNames()).toEqual(["r.png"]);
    expect(textarea().value).toBe("смотри\nещё");
  });

  test("a paste with text in it is left to the box, the picture is not taken", async () => {
    await setup();
    const ev = fireEvent.paste(textarea(), { clipboardData: { files: [png()], getData: (type: string) => (type === "text/plain" ? "A1" : "") } });
    expect(ev).toBe(true);
    await flush();
    expect(chips()).toHaveLength(0);
  });

  test("send waits for a picture still being prepared", async () => {
    const { d } = await setup();
    fireEvent.change(textarea(), { target: { value: "вот" } });
    fireEvent.paste(textarea(), { clipboardData: { files: [png("late.png")] } });
    expect((screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(d.of("prompt")).toHaveLength(0);
    await flush();
    send();
    expect(d.of("prompt")).toMatchObject([{ text: "вот", images: [{ name: "late.png" }] }]);
  });

  test("a full draft prepares no more pictures", async () => {
    await setup();
    const input = screen.getByTestId("composer-image-input");
    fireEvent.change(input, { target: { files: [png("1.png"), png("2.png"), png("3.png"), png("4.png")] } });
    await flush();
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL");
    fireEvent.change(input, { target: { files: [png("5.png"), png("6.png")] } });
    await flush();
    expect(read).not.toHaveBeenCalled();
    expect(chips()).toHaveLength(4);
    expect(screen.getByRole("alert").textContent).toBe("В сообщении не больше 4 картинок");
    read.mockRestore();
  });

  test("«Изменить» keeps a queued message queued when its pictures and the draft's do not fit together", async () => {
    await setup({ status: "running" });
    const input = screen.getByTestId("composer-image-input");
    fireEvent.change(input, { target: { files: [png("1.png"), png("2.png"), png("3.png")] } });
    await flush();
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    fireEvent.change(input, { target: { files: [png("4.png"), png("5.png")] } });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    expect(useQueueStore.getState().queues.s1).toHaveLength(1);
    expect(chipNames()).toEqual(["4.png", "5.png"]);
    expect(screen.getByRole("alert").textContent).toBe("В сообщении не больше 4 картинок");
  });

  test("Retry sends the failed turn's pictures again, reading one the snapshot sent without", async () => {
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
    // The provider connects the client.
    render(<DaemonProvider client={d.client}>{null}</DaemonProvider>);
    await settle();
    const p = retryImages(d.client, "s1", [
      { name: "a.png", mimeType: "image/png", bytes: 8, data: PNG_DATA },
      { name: "b.png", mimeType: "image/png", bytes: 8 },
    ]);
    await settle();
    const [read] = d.of("image.read");
    expect(read).toMatchObject({ id: "s1", name: "b.png" });
    await d.push({ t: "image", reqId: read!.reqId, id: "s1", name: "b.png", mimeType: "image/png", data: PNG_DATA });
    expect(await p).toEqual([
      { name: "a.png", mimeType: "image/png", data: PNG_DATA },
      { name: "b.png", mimeType: "image/png", data: PNG_DATA },
    ]);
  });

  test("a picture far from the view is not read until it comes near; Tab stays in the viewer", async () => {
    const observed: Element[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(el: Element) {
          observed.push(el);
        }
        disconnect() {}
      },
    );
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
    render(
      <I18nextProvider i18n={ru}>
        <DaemonProvider client={d.client}>
          <UserMessage text="" images={[{ name: "far.png", mimeType: "image/png", bytes: 8 }]} />
          <UserMessage text="" images={[{ name: "near.png", mimeType: "image/png", bytes: 8, data: PNG_DATA }]} />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    await act(async () => {
      await d.client.open("s1");
    });
    await settle();
    expect(observed).toHaveLength(1);
    expect(d.of("image.read")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Открыть картинку near.png" }));
    const dialog = screen.getByRole("dialog", { name: "near.png" });
    const close = screen.getByRole("button", { name: "Закрыть" });
    expect(document.activeElement).toBe(close);
    const tab = fireEvent.keyDown(close, { key: "Tab" });
    expect(tab).toBe(false);
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("codex round 2", () => {
  test("«Изменить» counts pictures still being prepared: the queued message stays", async () => {
    await setup({ status: "running" });
    const input = screen.getByTestId("composer-image-input");
    fireEvent.change(input, { target: { files: [png("1.png"), png("2.png"), png("3.png"), png("4.png")] } });
    await flush();
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    fireEvent.paste(textarea(), { clipboardData: { files: [png("new.png")] } });
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    expect(useQueueStore.getState().queues.s1).toHaveLength(1);
    await flush();
    expect(chipNames()).toEqual(["new.png"]);
  });

  test("pictures kept in a draft with a daemon that does not take them say why it cannot go", async () => {
    useAttachmentsStore.setState({ newSession: [], sessions: { s1: [{ id: 99, name: "old.png", mimeType: "image/png", data: PNG_DATA }] } });
    await setup({ protocolVersion: 41 });
    expect(screen.getByRole("alert").textContent).toBe("Демон старой версии не принимает картинки");
  });

  test("a paste of a file that is not a picture gets the line, as a drop does", async () => {
    await setup();
    fireEvent.paste(textarea(), { clipboardData: { files: [new File(["x"], "a.pdf", { type: "application/pdf" })] } });
    await flush();
    expect(chips()).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toBe("Можно прикрепить только картинки PNG, JPEG, GIF или WebP");
  });

  test("a read picture is let go when its thumbnail leaves the view", async () => {
    let notify: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
          notify = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
    render(
      <I18nextProvider i18n={ru}>
        <DaemonProvider client={d.client}>
          <UserMessage text="" images={[{ name: "gone.png", mimeType: "image/png", bytes: 8 }]} />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    await act(async () => {
      await d.client.open("s1");
    });
    await settle();
    await act(async () => notify!([{ isIntersecting: true }]));
    await settle();
    const [read] = d.of("image.read");
    await d.push({ t: "image", reqId: read!.reqId, id: "s1", name: "gone.png", mimeType: "image/png", data: PNG_DATA });
    await flush();
    expect(screen.getByRole("img", { name: "Картинка gone.png" })).toBeTruthy();
    await act(async () => notify!([{ isIntersecting: false }]));
    expect(screen.queryByRole("img", { name: "Картинка gone.png" })).toBeNull();
    // Back in view: from the cache, no second read.
    await act(async () => notify!([{ isIntersecting: true }]));
    await flush();
    expect(screen.getByRole("img", { name: "Картинка gone.png" })).toBeTruthy();
    expect(d.of("image.read")).toHaveLength(1);
  });
});

test("a large picture is drawn at 1280 on its long side, never larger than it is", () => {
  expect(fitSize(2560, 1600)).toEqual({ width: 1280, height: 800 });
  expect(fitSize(1000, 3000)).toEqual({ width: 427, height: 1280 });
  expect(fitSize(800, 600)).toEqual({ width: 800, height: 600 });
});

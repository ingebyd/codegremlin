// POLISH-208: a new code session without a project folder (screen 20). When the folder is the only thing missing,
// the grey send button says «Выберите папку проекта» on hover and focus, and ↵ or a click opens the folder picker and
// highlights «Выбрать папку»; the text and pictures stay, nothing is sent. Other reasons for a grey button keep it
// disabled with no hint.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createI18n } from "@/i18n";
import { attachmentsOf, setAttachments, useAttachmentsStore } from "./attachments";
import { useNewSessionDraft, useSessionDrafts } from "./draft";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { NewSessionChat, resetFirstLaunchMenu } from "./NewSessionChat";
import { SendButton } from "./controls";
import { defaultsActions, useDefaultsStore } from "@/features/settings/defaults/defaultsStore";
import { CONNECTIONS, MODELS as SCANS } from "@/stand/screens/settings";
import { useQueueStore } from "./queue";

const MODELS = [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }];
const PNG = { name: "image.png", mimeType: "image/png", data: "iVBORw0KGgo=" };

function mount(d: FakeDaemon, children: ReactNode, lang: "ru" | "en" = "ru") {
  return render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
}

/** A daemon with a session, so its model is chosen and the model list does not open by itself. */
const daemon = () => new FakeDaemon({ sessions: [session()], models: MODELS });

function agent(pick: () => Promise<string | null>) {
  const pickFolder = vi.fn(pick);
  window.agent = { daemon: vi.fn(), pickFolder, homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
  return pickFolder;
}

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(textbox(), { target: { value: text } });
const sendButton = (name = "Отправить") => screen.getByRole("button", { name }) as HTMLButtonElement;
const folderButton = () => screen.getByRole("button", { name: /Выбрать папку/ });
const tooltip = () => screen.queryByRole("tooltip");

beforeEach(() => {
  useQueueStore.setState({ queues: {} });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  useSessionDrafts.setState({ drafts: {} });
  useAttachmentsStore.setState({ newSession: [], sessions: {} });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

describe("the folder is the only thing missing", () => {
  test("the send button stays grey and says so on hover and on focus (ru)", async () => {
    agent(async () => null);
    mount(daemon(), <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("Сделай resume");
    const send = sendButton();
    expect(send.dataset.blocked).toBe("");
    expect(send.disabled).toBe(false);
    expect(send.className).toMatch(/sendEmpty/);
    expect(tooltip()).toBeNull();
    // The description is there before any hover or focus (a screen reader's virtual cursor).
    expect(document.getElementById(send.getAttribute("aria-describedby")!)?.textContent).toBe("Выберите папку проекта");

    fireEvent.mouseEnter(send.parentElement!);
    expect(tooltip()?.textContent).toBe("Выберите папку проекта");
    // The pointer may move onto the hint: it is inside the button's wrapper.
    expect(send.parentElement!.contains(tooltip())).toBe(true);
    fireEvent.mouseLeave(send.parentElement!);
    expect(tooltip()).toBeNull();

    fireEvent.focus(send);
    expect(tooltip()?.textContent).toBe("Выберите папку проекта");
    fireEvent.blur(send);
    expect(tooltip()).toBeNull();
  });

  test("the hint in English", async () => {
    agent(async () => null);
    mount(daemon(), <NewSessionChat onCreated={() => {}} />, "en");
    await settle();
    type("Fix the build");
    fireEvent.mouseEnter(sendButton("Send").parentElement!);
    expect(tooltip()?.textContent).toBe("Choose a project folder");
  });

  test("a click opens the picker and highlights «Выбрать папку»; after a pick the text stays and nothing is sent", async () => {
    const pick = agent(async () => "/Users/me/dev/Code-Gremlin");
    const d = daemon();
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("Сделай resume");
    expect(folderButton().dataset.highlight).toBeUndefined();

    let resolve!: (p: string | null) => void;
    pick.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    fireEvent.click(sendButton());
    expect(pick).toHaveBeenCalledTimes(1);
    // Highlighted while the picker is open.
    expect(folderButton().dataset.highlight).toBe("");
    await act(async () => resolve("/Users/me/dev/Code-Gremlin"));

    const folder = screen.getByRole("button", { name: /Code-Gremlin/ });
    expect(folder.dataset.highlight).toBeUndefined();
    expect(textbox().value).toBe("Сделай resume");
    expect(d.of("create")).toHaveLength(0);
    // Ready now; the next send creates the session.
    const send = sendButton();
    expect(send.disabled).toBe(false);
    expect(send.dataset.blocked).toBeUndefined();
    fireEvent.mouseEnter(send.parentElement!);
    expect(tooltip()).toBeNull();
    fireEvent.click(send);
    expect(d.of("create")).toMatchObject([{ cwd: "/Users/me/dev/Code-Gremlin", prompt: "Сделай resume" }]);
  });

  test("↵ opens the picker too; a cancelled picker keeps the highlight and the text, nothing is sent", async () => {
    const pick = agent(async () => null);
    const d = daemon();
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("Сделай resume");
    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "Enter" });
    });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(folderButton().dataset.highlight).toBe("");
    expect(textbox().value).toBe("Сделай resume");
    expect(d.of("create")).toHaveLength(0);
    // ⇧↵ is still a new line, not a send.
    fireEvent.keyDown(textbox(), { key: "Enter", shiftKey: true });
    expect(pick).toHaveBeenCalledTimes(1);
  });

  test("pictures alone count as a message: ↵ opens the picker and the pictures stay after the pick", async () => {
    const pick = agent(async () => "/Users/me/dev/Code-Gremlin");
    const d = daemon();
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    act(() => setAttachments(null, [PNG]));
    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "Enter" });
    });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(attachmentsOf(useAttachmentsStore.getState(), null)).toMatchObject([PNG]);
    expect(d.of("create")).toHaveLength(0);
  });
});

describe("the send button", () => {
  test("Escape hides the hint until the pointer comes back", async () => {
    agent(async () => null);
    mount(daemon(), <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("Сделай resume");
    const wrap = sendButton().parentElement!;
    fireEvent.mouseEnter(wrap);
    expect(tooltip()).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(tooltip()).toBeNull();
    fireEvent.mouseLeave(wrap);
    fireEvent.mouseEnter(wrap);
    expect(tooltip()).not.toBeNull();
  });

  test("«Стоп» turning into «Отправить» keeps the same button (the focus stays)", () => {
    const view = render(
      <I18nextProvider i18n={createI18n("ru")}>
        <SendButton state="running" onStop={() => {}} />
      </I18nextProvider>,
    );
    const stop = screen.getByRole("button", { name: "Остановить" });
    stop.focus();
    view.rerender(
      <I18nextProvider i18n={createI18n("ru")}>
        <SendButton state="ready" onSend={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("button", { name: "Отправить" })).toBe(stop);
    expect(document.activeElement).toBe(stop);
  });
});

describe("other reasons keep today's grey button, with no hint", () => {
  const noHint = async (pick: ReturnType<typeof agent>) => {
    const send = sendButton();
    expect(send.disabled).toBe(true);
    expect(send.dataset.blocked).toBeUndefined();
    fireEvent.mouseEnter(send.parentElement!);
    fireEvent.focus(send);
    expect(tooltip()).toBeNull();
    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "Enter" });
    });
    expect(pick).not.toHaveBeenCalled();
    expect(folderButton().dataset.highlight).toBeUndefined();
  };

  test("empty text", async () => {
    const pick = agent(async () => "/x");
    mount(daemon(), <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("   ");
    await noHint(pick);
  });

  test("no model", async () => {
    const pick = agent(async () => "/x");
    mount(new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: "gone" } })], models: MODELS }), <NewSessionChat onCreated={() => {}} />);
    await settle();
    expect(screen.getByRole("button", { name: /Выбрать модель/ })).toBeTruthy();
    type("Сделай resume");
    await noHint(pick);
  });

  test("no connection to the daemon", async () => {
    const pick = agent(async () => "/x");
    const d = daemon();
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("Сделай resume");
    // Connected with a model: the folder is all that is missing.
    expect(sendButton().dataset.blocked).toBe("");
    // The link drops; the model stays chosen, only the connection is missing now.
    await d.drop({});
    expect(screen.getByRole("button", { name: /qwen3.8-27b/ })).toBeTruthy();
    await noHint(pick);
  });

  test("the chip model's connection still being scanned", async () => {
    const pick = agent(async () => "/x");
    const [local, other] = CONNECTIONS;
    useDefaultsStore.setState({ chipModel: { connectionId: other!.id, modelId: "x" } });
    try {
      const d = daemon();
      mount(d, <NewSessionChat onCreated={() => {}} />);
      await settle();
      await d.push({ t: "connections", connections: [local!, other!], defaultConnectionId: local!.id });
      await d.push({ t: "connectionModels", ...SCANS[local!.id]! });
      await settle();
      const menu = screen.queryAllByRole("menuitem");
      if (menu.length === 0) fireEvent.click(screen.getByRole("button", { name: /Выбрать модель|qwen/ }));
      fireEvent.click(screen.getAllByRole("menuitem").find((m) => m.textContent?.includes(SCANS[local!.id]!.models[0]!.id))!);
      type("Сделай resume");
      await noHint(pick);
    } finally {
      defaultsActions.load(undefined);
    }
  });

  test("a session being created", async () => {
    const pick = agent(async () => "/x");
    mount(daemon(), <NewSessionChat onCreated={() => {}} />);
    await settle();
    type("Сделай resume");
    act(() => useNewSessionDraft.setState({ creating: true }));
    await noHint(pick);
  });

  test("the «Чат» mode has no folder and no hint", async () => {
    agent(async () => "/x");
    mount(daemon(), <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    type("Привет");
    const send = sendButton();
    expect(send.dataset.blocked).toBeUndefined();
    fireEvent.mouseEnter(send.parentElement!);
    expect(tooltip()).toBeNull();
  });

  test("a project's form (screen 4) always has its folder: no hint there", async () => {
    agent(async () => "/x");
    mount(daemon(), <NewSessionChat cwd="/tmp/x" onCreated={() => {}} />);
    await settle();
    expect(tooltip()).toBeNull();
    expect(screen.queryByRole("button", { name: "Начать" })).toBeTruthy();
    type("");
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Начать" }));
    expect(tooltip()).toBeNull();
  });
});

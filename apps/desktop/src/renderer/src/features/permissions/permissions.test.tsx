// CONN-038: permission cards, their keys and answers, the mode menu, the waiting recap and notification.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PermissionRequest, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { SessionComposer } from "@/features/composer/SessionComposer";
import { NewSessionChat, resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft, useSessionDrafts } from "@/features/composer/draft";
import { recapOf } from "@/features/sidebar/SessionTree";
import { Transcript } from "@/features/transcript";
import { notificationFor } from "../../../../shared/sessionNotify";
import { usePermissionErrors, useWatchPermissionErrors } from "./errors";
import { PermissionCard } from "./PermissionCard";

const ru = createI18n("ru");

const NORMAL: PermissionRequest = {
  id: "r1",
  toolCallId: "c1",
  tool: "bash",
  args: { command: "pnpm add better-sqlite3@11.3.0" },
  dangerous: false,
  reasons: [{ code: "unknown_command", params: { command: "pnpm add better-sqlite3@11.3.0" } }],
  alwaysRules: [{ kind: "command", prefix: "pnpm add" }],
  project: "/Users/me/dev/Code-Gremlin",
  at: 1,
};

const DANGER: PermissionRequest = {
  id: "r2",
  toolCallId: "c2",
  tool: "bash",
  args: { command: "rm -rf ~/dev/Coding-Agent/build" },
  dangerous: true,
  reasons: [
    { code: "denylist", params: { pattern: "rm -rf", command: "rm -rf ~/dev/Coding-Agent/build" } },
    { code: "outside_worktree", params: { path: "/Users/me/dev/Coding-Agent/build" } },
  ],
  project: "/Users/me/dev/Code-Gremlin",
  at: 1,
};

const waiting = (request: PermissionRequest, over: Partial<SessionMeta> = {}) => session({ status: "waiting", permissionMode: "auto", permissionRequest: request, ...over });

function Watch() {
  useWatchPermissionErrors();
  return null;
}

async function mount(d: FakeDaemon, children: ReactNode, open = "s1") {
  const view = render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <Watch />
        {children}
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open(open).catch(() => {});
  });
  await settle();
  return view;
}

const chat = (id = "s1") => (
  <>
    <Transcript sessionId={id} />
    <SessionComposer sessionId={id} />
  </>
);

/** jsdom lays nothing out: the card reports a box on screen (↵ needs it visible). */
let cardBox = { top: 100, bottom: 138, height: 38 };
beforeEach(() => {
  cardBox = { top: 100, bottom: 138, height: 38 };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const box = this.hasAttribute("data-permission-card") ? cardBox : { top: 0, bottom: 0, height: 0 };
    return { ...box, left: 0, right: 720, width: 720, x: 0, y: box.top, toJSON: () => ({}) } as DOMRect;
  });
  vi.stubGlobal("ResizeObserver", undefined);
  usePermissionErrors.setState({ errors: new Map() });
  useSessionDrafts.setState({ drafts: {} });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PermissionCard", () => {
  const card = (request: PermissionRequest, onReply = vi.fn()) => {
    render(
      <I18nextProvider i18n={ru}>
        <PermissionCard request={request} onReply={onReply} />
      </I18nextProvider>,
    );
    return onReply;
  };

  test("normal: tool, command, Запретить, Всегда, Разрешить ↵", () => {
    const onReply = card(NORMAL);
    expect(screen.getByText("bash")).toBeTruthy();
    expect(screen.getByText("pnpm add better-sqlite3@11.3.0")).toBeTruthy();
    const buttons = screen.getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Запретить", "Всегда", "Разрешить↵"]);
    expect(screen.getByRole("button", { name: "Всегда" }).title).toBe("Без вопросов во всех сессиях проекта: команды «pnpm add …»");
    fireEvent.click(screen.getByRole("button", { name: "Всегда" }));
    fireEvent.click(screen.getByRole("button", { name: /Разрешить/ }));
    fireEvent.click(screen.getByRole("button", { name: "Запретить" }));
    expect(onReply.mock.calls.map((c) => c[0])).toEqual(["always", "once", "deny"]);
  });

  test("normal without alwaysRules: no «Всегда»", () => {
    card({ ...NORMAL, alwaysRules: undefined });
    expect(screen.queryByRole("button", { name: "Всегда" })).toBeNull();
  });

  test("dangerous: title, reasons, command, consequence; Запретить first, Разрешить один раз, no Всегда or ↵", () => {
    const onReply = card(DANGER);
    expect(screen.getByText("Опасная команда")).toBeTruthy();
    expect(screen.getByText("denylist: rm -rf · вне worktree")).toBeTruthy();
    expect(screen.getByText("$")).toBeTruthy();
    expect(screen.getByText("rm -rf ~/dev/Coding-Agent/build")).toBeTruthy();
    expect(screen.getByText("Команда из списка опасных: её последствия может быть не отменить")).toBeTruthy();
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Запретить", "Разрешить один раз"]);
    fireEvent.click(screen.getByRole("button", { name: "Разрешить один раз" }));
    expect(onReply).toHaveBeenCalledWith("once");
  });

  test("write: the text it would write opens under the row; ↵ does not wait for it", () => {
    card({ ...NORMAL, tool: "write", args: { path: "c.txt", content: "secret = 1" }, alwaysRules: [{ kind: "edit" }] });
    expect(screen.queryByText("secret = 1")).toBeNull();
    const toggle = screen.getByRole("button", { name: /^c\.txt/ });
    expect(toggle.closest("[data-permission-hidden]")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("content")).toBeTruthy();
    expect(screen.getByText("secret = 1")).toBeTruthy();
  });

  test("dangerous edit: old and new texts under the path", () => {
    card({ ...DANGER, tool: "edit", args: { path: "/etc/x", old: "a", new: "b" }, reasons: [{ code: "outside_worktree", params: { path: "/etc/x" } }] });
    expect(screen.getByText("old")).toBeTruthy();
    expect(screen.getByText("new")).toBeTruthy();
  });

  test("dangerous read outside the worktree: «Опасное действие» with the path", () => {
    card({ ...DANGER, tool: "read", args: { path: "/etc/hosts" }, reasons: [{ code: "outside_worktree", params: { path: "/etc/hosts" } }] });
    expect(screen.getByText("Опасное действие")).toBeTruthy();
    expect(screen.getByText("read")).toBeTruthy();
    expect(screen.getByText("Агент прочитает /etc/hosts вне worktree сессии")).toBeTruthy();
  });

  test("a chat (POLISH-222): a protected place is said as such; «Всегда» holds in this chat only", () => {
    card({ ...DANGER, tool: "read", args: { path: "~/.ssh/id_ed25519" }, reasons: [{ code: "sensitive_path", params: { path: "/Users/me/.ssh/id_ed25519" } }], project: "chat:c1" });
    expect(screen.getByText("защищённое место")).toBeTruthy();
    expect(screen.getByText("Агент прочитает /Users/me/.ssh/id_ed25519: здесь ключи, пароли или данные Code Gremlin")).toBeTruthy();
    cleanup();
    card({ ...NORMAL, tool: "write", args: { path: "~/a.txt", content: "x" }, reasons: [{ code: "chat_change", params: { tool: "write" } }], alwaysRules: [{ kind: "edit" }], project: "chat:c1" });
    expect(screen.getByRole("button", { name: "Всегда" }).getAttribute("title")).toBe("Без вопросов в этом чате: все правки файлов");
  });

  test("a chat (POLISH-222): a file with another hard link says its other name may be protected", () => {
    card({ ...DANGER, tool: "read", args: { path: "~/copy" }, reasons: [{ code: "hard_link", params: { path: "/Users/me/copy" } }], project: "chat:c1" });
    expect(screen.getByText("жёсткая ссылка")).toBeTruthy();
    expect(screen.getByText("Агент прочитает /Users/me/copy: у файла есть другое имя, оно может быть в защищённом месте")).toBeTruthy();
  });
});

describe("connected card", () => {
  test("shows under the transcript of a waiting session and answers with the buttons", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    fireEvent.click(screen.getByRole("button", { name: /Разрешить/ }));
    expect(d.of("permissionReply").map((m) => [m.id, m.requestId, m.decision])).toEqual([["s1", "r1", "once"]]);
    // While the answer is on its way the buttons wait.
    expect((screen.getByRole("button", { name: "Запретить" }) as HTMLButtonElement).disabled).toBe(true);
    await d.push({ t: "permissionResolved", id: "s1", requestId: "r1", outcome: "once" });
    await d.push({ t: "session", session: session({ status: "running", permissionMode: "auto" }) });
    expect(screen.queryByRole("button", { name: "Запретить" })).toBeNull();
  });

  test("↵ allows a normal request from the empty composer, Esc denies; text in the composer keeps ↵", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "подожди" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(d.of("permissionReply")).toHaveLength(0);
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["once"]);
    // Only the text went out as a message (↵ with text is the composer's).
    expect(d.of("prompt").map((m) => m.text)).toEqual(["подожди"]);
  });

  test("↵ and Esc on the focused web shield do not answer the card (POLISH-184)", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL, { webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    await mount(d, chat());
    const shield = document.querySelector<HTMLElement>("[data-web-taint]")!;
    act(() => shield.focus());
    fireEvent.keyDown(shield, { key: "Enter" });
    fireEvent.keyDown(shield, { key: "Escape" });
    expect(d.of("permissionReply")).toHaveLength(0);
    expect(shield.querySelector("[role=tooltip]")).toBeNull();
  });

  test("Esc from the composer closes the hovered web shield's tooltip first, then denies (POLISH-184)", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL, { webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    await mount(d, chat());
    const shield = document.querySelector<HTMLElement>("[data-web-taint]")!;
    const box = screen.getByRole("textbox");
    act(() => box.focus());
    fireEvent.mouseEnter(shield);
    expect(shield.querySelector("[role=tooltip]")).not.toBeNull();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(shield.querySelector("[role=tooltip]")).toBeNull();
    expect(d.of("permissionReply")).toHaveLength(0);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["deny"]);
  });

  test("a multi-line command: ↵ waits until the hidden lines are opened", async () => {
    const d = new FakeDaemon({ sessions: [waiting({ ...NORMAL, args: { command: "echo a\nrm -rf ~/x" } })] });
    await mount(d, chat());
    expect(screen.queryByText("rm -rf ~/x")).toBeNull();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(d.of("permissionReply")).toHaveLength(0);
    const toggle = screen.getByRole("button", { name: /^echo a/ });
    expect(toggle.textContent).toBe("echo a+1 строка");
    fireEvent.click(toggle);
    expect(screen.getByText(/rm -rf ~\/x/)).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["once"]);
  });

  test("↵ waits while the card is not on screen (scrolled away)", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    cardBox = { top: 2000, bottom: 2038, height: 38 };
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(d.of("permissionReply")).toHaveLength(0);
    cardBox = { top: 100, bottom: 138, height: 38 };
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["once"]);
  });

  test("an input (the rename field) keeps its ↵ and Esc even when empty", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(d.of("permissionReply")).toHaveLength(0);
    input.remove();
  });

  test("the terminal's screen keeps its ↵ and Esc (xterm types into an empty textarea)", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    const screenEl = document.createElement("div");
    screenEl.setAttribute("data-own-keys", "");
    const helper = document.createElement("textarea");
    screenEl.append(helper);
    document.body.append(screenEl);
    helper.focus();
    fireEvent.keyDown(helper, { key: "Enter" });
    fireEvent.keyDown(helper, { key: "Escape" });
    expect(d.of("permissionReply")).toHaveLength(0);
    screenEl.remove();
  });

  test("↵ waits while a menu is open (it may cover the card)", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    fireEvent.click(screen.getByRole("button", { name: "Режим разрешений: Авто" }));
    (screen.getByRole("textbox") as HTMLTextAreaElement).focus();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("permissionReply")).toHaveLength(0);
  });

  test("Esc denies from anywhere outside a field", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["deny"]);
  });

  test("a card under the settings (inert transcript) takes neither Esc nor ↵", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    const { container } = await mount(d, chat());
    container.setAttribute("inert", "");
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(esc);
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(d.of("permissionReply")).toHaveLength(0);
    // Esc stays free for the settings to close.
    expect(esc.defaultPrevented).toBe(false);
    container.removeAttribute("inert");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["deny"]);
  });

  test("dangerous: ↵ does nothing, Esc denies", async () => {
    const d = new FakeDaemon({ sessions: [waiting(DANGER)] });
    await mount(d, chat());
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(d.of("permissionReply")).toHaveLength(0);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(d.of("permissionReply").map((m) => m.decision)).toEqual(["deny"]);
  });

  test("a failed answer is a line under the composer", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    fireEvent.click(screen.getByRole("button", { name: "Запретить" }));
    const reqId = d.of("permissionReply")[0]!.reqId!;
    await d.push({ t: "error", reqId, code: "permission_request_gone", params: { id: "s1", requestId: "r1" } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Запрос уже снят: ход остановлен или на него ответили");
    // The buttons are free again (the next request can be answered).
    expect((screen.getByRole("button", { name: "Запретить" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("«Всегда» whose rule was not saved: the line says it holds until restart", async () => {
    const d = new FakeDaemon({ sessions: [waiting(NORMAL)] });
    await mount(d, chat());
    fireEvent.click(screen.getByRole("button", { name: "Всегда" }));
    const reqId = d.of("permissionReply")[0]!.reqId!;
    await d.push({ t: "permissionResolved", id: "s1", requestId: "r1", outcome: "always" });
    await d.push({ t: "error", reqId, code: "config_write_failed", params: { path: "/tmp/home/config.json" } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Правило не сохранилось в /tmp/home/config.json: оно действует до перезапуска демона");
    // The turn goes on at once: the line stays.
    await d.push({ t: "session", session: session({ status: "done", permissionMode: "auto" }) });
    expect(screen.getByRole("alert").textContent).toContain("Правило не сохранилось");
  });

  test("a chip's card is on the chip's transcript", async () => {
    const parent = session({ id: "p1", status: "running", permissionMode: "auto" });
    const chip = waiting(NORMAL, { id: "c1", parentId: "p1", title: "Тесты" });
    const d = new FakeDaemon({ sessions: [parent, chip] });
    await mount(d, chat("c1"), "c1");
    fireEvent.click(screen.getByRole("button", { name: /Разрешить/ }));
    expect(d.of("permissionReply").map((m) => [m.id, m.decision])).toEqual([["c1", "once"]]);
  });
});

describe("mode menu", () => {
  test("a root session changes its mode from the menu", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto" })] });
    await mount(d, chat());
    const button = screen.getByRole("button", { name: "Режим разрешений: Авто" });
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const items = screen.getAllByRole("menuitemradio");
    expect(items.map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([
      ["Запрос", "false"],
      ["Авто", "true"],
      ["Bypass", "false"],
    ]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Запрос" }));
    expect(d.of("setPermissionMode").map((m) => [m.id, m.mode])).toEqual([["s1", "ask"]]);
    // The current mode again is sent as well (it saves what the daemon holds after a failed save).
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Авто" }));
    expect(d.of("setPermissionMode").map((m) => m.mode)).toEqual(["ask", "auto"]);
    expect(screen.queryByRole("menu")).toBeNull();
    // The daemon refuses: the line under the composer.
    await d.push({ t: "error", reqId: d.of("setPermissionMode")[1]!.reqId!, code: "save_failed", params: { id: "s1" } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Режим не сохранился: он действует до перезапуска демона");
  });

  test("a chip's mode follows the parent: no menu", async () => {
    const d = new FakeDaemon({ sessions: [session({ id: "p1", permissionMode: "ask" }), session({ id: "c1", parentId: "p1", permissionMode: "ask" })] });
    await mount(d, chat("c1"), "c1");
    const button = screen.getByRole("button", { name: "Режим разрешений: Запрос" });
    expect(button.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(d.of("setPermissionMode")).toHaveLength(0);
  });

  test("new session: the daemon's default mode, a picked one goes into create", async () => {
    const d = new FakeDaemon({
      sessions: [],
      models: [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }],
      permissionRules: { defaultMode: "ask", auto: { allow: [], deny: [] }, projects: [] },
    });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => "/Users/me/dev/Code-Gremlin"), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    await mount(d, <NewSessionChat onCreated={() => {}} />, "none");
    // First launch: the model list is open; pick the model.
    fireEvent.click(screen.getByRole("menuitem", { name: /qwen3.8-27b/ }));
    const button = screen.getByRole("button", { name: "Режим разрешений: Запрос" });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Bypass" }));
    expect(screen.getByRole("button", { name: "Режим разрешений: Bypass" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "задача" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("create")[0]).toMatchObject({ permissionMode: "bypass" });
    delete window.agent;
  });

  test("new session without a pick leaves the mode to the daemon", async () => {
    const d = new FakeDaemon({ sessions: [], models: [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }] });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => "/Users/me/dev/Code-Gremlin"), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    await mount(d, <NewSessionChat onCreated={() => {}} />, "none");
    // First launch: the model list is open; pick the model.
    fireEvent.click(screen.getByRole("menuitem", { name: /qwen3.8-27b/ }));
    expect(screen.getByRole("button", { name: "Режим разрешений: Авто" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "задача" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("create")[0]).not.toHaveProperty("permissionMode");
    delete window.agent;
  });
});

describe("waiting session outside the chat", () => {
  test("sidebar recap and the macOS notification say what it waits for", () => {
    const s = waiting(NORMAL);
    expect(recapOf(s, undefined, ru.t)).toBe("Ждёт разрешения: pnpm add better-sqlite3@11.3.0");
    // The notification names the tool only: a command may carry a secret.
    expect(notificationFor({ session: s, kind: "waiting" }, [s], "ru").body).toBe("Ждёт разрешения: bash");
    expect(notificationFor({ session: s, kind: "waiting" }, [s], "en").body).toBe("Waiting for permission: bash");
    const plain = session({ status: "waiting", recap: "x" });
    expect(notificationFor({ session: plain, kind: "waiting" }, [plain], "ru").body).toBe("Ждёт вашего ответа");
  });
});

describe("dev_server card (BRW-155)", () => {
  test("the subject is the start command; the folder and port show, so two packages' cards differ", async () => {
    const { requestSubject } = await import("./text");
    const subject = requestSubject({ tool: "dev_server", args: { action: "start", command: "pnpm dev", cwd: "apps/web", port: 5173 } });
    expect(subject.line).toBe("start pnpm dev");
    expect(subject.details).toEqual([
      { name: "cwd", text: "apps/web" },
      { name: "port", text: "5173" },
    ]);
    expect(requestSubject({ tool: "dev_server", args: { action: "start", command: "pnpm dev" } }).details).toEqual([]);
  });
});

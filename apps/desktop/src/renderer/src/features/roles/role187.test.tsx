// ROLE-187 in the window: the role dropdown next to the mode under the composer of an open session (a pick sends
// `setRole`, a pending role shows with its tooltip, a failure says why), roles for large models off on a small model
// with the hint, no list in a chat with one role, the transcript line «Роль: …», the new session screen (the field of
// screen 4 and the row of screen 20, `create` with the picked role), and an old daemon without roles (no list).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import type { ChatMessage, ModelInfo, RoleInfo } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { NewSessionChat, resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft } from "@/features/composer/draft";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";
import { useRoleChange } from "./SessionRole";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const MODELS: ModelInfo[] = [
  { id: "qwen3.8-27b", contextWindow: 65536, loaded: true },
  { id: "tiny-4b", contextWindow: 16384 },
];

const role = (id: RoleInfo["id"], ru: string, en: string, kinds: RoleInfo["kinds"], over: Partial<RoleInfo> = {}): RoleInfo => ({
  id,
  name: { ru, en },
  description: { ru: `Описание ${ru}`, en: `About ${en}` },
  kinds,
  defaultFor: [],
  largeModel: false,
  groups: [],
  writes: "any",
  skills: [],
  ...over,
});

const ROLES: RoleInfo[] = [
  role("companion", "Собеседник", "Companion", ["chat"], { defaultFor: ["chat"] }),
  role("coder", "Кодер", "Coder", ["code", "scratch", "chip"], { defaultFor: ["code", "scratch", "chip"] }),
  role("orchestrator", "Оркестратор", "Orchestrator", ["code"], { largeModel: true }),
  role("reviewer", "Ревьюер", "Reviewer", ["code", "scratch", "chip"], { largeModel: true, writes: "none" }),
  role("pm", "PM", "PM", ["chat", "code", "scratch", "chip"], { writes: "plan" }),
  role("designer", "Дизайнер", "Designer", ["chat", "code", "scratch", "chip"]),
];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: async () => READY,
    restartDaemon: async () => READY,
    rediscoverDaemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: vi.fn(async () => null),
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useRoleChange.setState({ errors: new Map(), changing: new Set() });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function wrap(d: FakeDaemon, children: ReactNode, lang: "ru" | "en" = "ru") {
  return render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
}

async function mountSession(d: FakeDaemon, lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  wrap(d, <ConnectedMainWindow />, lang);
  await settle();
  await act(async () => openSession("s1"));
  await settle();
}

const roleButton = (name: string) => screen.getByRole("button", { name: `Роль: ${name}` }) as HTMLButtonElement;

describe("open session", () => {
  test("the role next to the mode; a pick sends setRole, the role shows once the daemon says so", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "coder" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    fireEvent.click(roleButton("Кодер"));
    // The roles of a code session, each with its description.
    const items = screen.getAllByRole("menuitemradio");
    expect(items.map((i) => i.textContent)).toEqual([
      "КодерОписание Кодер",
      "ОркестраторОписание Оркестратор",
      "РевьюерОписание Ревьюер",
      "PMОписание PM",
      "ДизайнерОписание Дизайнер",
    ]);
    expect(items[0]!.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Ревьюер/ }));
    expect(d.of("setRole")).toMatchObject([{ id: "s1", role: "reviewer" }]);
    await d.push({ t: "roleSet", reqId: d.of("setRole")[0]!.reqId, id: "s1", role: "reviewer", pending: false });
    await d.push({ t: "session", session: session({ role: "reviewer" }) });
    expect(roleButton("Ревьюер")).toBeTruthy();
  });

  test("a change during a turn shows the coming role with its tooltip", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "coder", pendingRole: "pm", status: "running" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    expect(roleButton("PM").title).toBe("Со следующего хода: PM");
  });

  test("roles for large models are off on a small model, with the hint", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "coder", model: { connectionId: "local", modelId: "tiny-4b" } })], models: MODELS, roles: ROLES });
    await mountSession(d);
    fireEvent.click(roleButton("Кодер"));
    const reviewer = screen.getByRole("menuitemradio", { name: /Ревьюер/ }) as HTMLButtonElement;
    expect(reviewer.disabled).toBe(true);
    expect(reviewer.title).toBe("Нужна модель с окном от 32K");
    expect(reviewer.textContent).toBe("РевьюерНужна модель с окном от 32K");
    expect((screen.getByRole("menuitemradio", { name: /Оркестратор/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("menuitemradio", { name: /Дизайнер/ }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(reviewer);
    expect(d.of("setRole")).toHaveLength(0);
  });

  test("a refused change says why under the composer", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "coder" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    fireEvent.click(roleButton("Кодер"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Оркестратор/ }));
    const reqId = d.of("setRole")[0]!.reqId;
    await d.push({ t: "error", reqId, code: "role_unavailable", params: { role: "orchestrator", reason: "small_model", window: 16384, minWindow: 32768 } });
    expect(screen.getByRole("alert").textContent).toBe("Нужна модель с окном от 32K: роль не сменилась");
  });

  test("nothing is sent while a role change is on its way; a refused change leaves the text in the box", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "coder" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    fireEvent.click(roleButton("Кодер"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Ревьюер/ }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "проверь" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("prompt")).toHaveLength(0);
    await d.push({ t: "error", reqId: d.of("setRole")[0]!.reqId, code: "role_unavailable", params: { role: "reviewer", reason: "small_model", window: 16384, minWindow: 32768 } });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("проверь");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("prompt")).toHaveLength(1);
  });

  test("a failure of an earlier pick does not come back after a later pick", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "coder" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    fireEvent.click(roleButton("Кодер"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Ревьюер/ }));
    fireEvent.click(roleButton("Кодер"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /PM/ }));
    const [first, second] = d.of("setRole");
    await d.push({ t: "error", reqId: first!.reqId, code: "role_unavailable", params: { role: "reviewer", reason: "small_model", window: 16384, minWindow: 32768 } });
    expect(screen.queryByRole("alert")).toBeNull();
    await d.push({ t: "roleSet", reqId: second!.reqId, id: "s1", role: "pm", pending: false });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a chat with its roles shows the list; a kind with one role does not", async () => {
    const d = new FakeDaemon({ sessions: [session({ chat: true, role: "companion" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    fireEvent.click(roleButton("Собеседник"));
    expect(screen.getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual(["СобеседникОписание Собеседник", "PMОписание PM", "ДизайнерОписание Дизайнер"]);
    cleanup();
    // A daemon whose chat has only one role: no list there.
    const one = new FakeDaemon({ sessions: [session({ chat: true, role: "companion" })], models: MODELS, roles: ROLES.slice(0, 2) });
    await mountSession(one);
    expect(screen.queryByRole("button", { name: /^Роль:/ })).toBeNull();
  });

  test("English names in an English window", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "designer" })], models: MODELS, roles: ROLES });
    await mountSession(d, "en");
    expect(screen.getByRole("button", { name: "Role: Designer" })).toBeTruthy();
  });

  test("the transcript line «Роль: …», also for a fall back on a small model", async () => {
    const messages: ChatMessage[] = [
      { role: "user", text: "Привет", timestamp: 1 },
      { role: "assistant", text: "Здравствуйте", thinking: "", toolCalls: [], timestamp: 2 },
      { role: "roleChange", from: "coder", to: "reviewer", reason: "user", timestamp: 3 },
      { role: "user", text: "Дальше", timestamp: 4 },
      { role: "roleChange", from: "reviewer", to: "coder", reason: "small_model", timestamp: 5 },
    ];
    const d = new FakeDaemon({ sessions: [session({ role: "coder" })], models: MODELS, roles: ROLES, messages: { s1: messages } });
    await mountSession(d);
    expect(screen.getByRole("separator", { name: "Роль: Ревьюер" })).toBeTruthy();
    expect(screen.getByRole("separator", { name: "Роль: Кодер (модель мала для роли Ревьюер)" })).toBeTruthy();
    const text = document.body.textContent ?? "";
    expect(text.indexOf("Здравствуйте")).toBeLessThan(text.indexOf("Роль: Ревьюер"));
    expect(text.indexOf("Роль: Ревьюер")).toBeLessThan(text.indexOf("Дальше"));
  });

  test("an old daemon without roles: no list", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS, protocolVersion: 45 });
    await mountSession(d);
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Роль:/ })).toBeNull();
  });
});

describe("new session", () => {
  test("screen 4: the «Роль» field with the description; create carries the picked role", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS, roles: ROLES });
    wrap(d, <NewSessionChat cwd="/Users/me/dev/Code-Gremlin" onCreated={() => {}} />);
    await settle();
    expect(screen.getByText("Роль")).toBeTruthy();
    expect(screen.getByText("Описание Кодер")).toBeTruthy();
    fireEvent.click(roleButton("Кодер"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Оркестратор/ }));
    expect(screen.getByText("Описание Оркестратор")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "задача" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    expect(d.of("create")).toMatchObject([{ cwd: "/Users/me/dev/Code-Gremlin", role: "orchestrator" }]);
  });

  test("no pick: create carries no role; a small model turns the large roles off", async () => {
    const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: "tiny-4b" } })], models: [MODELS[1]!], roles: ROLES });
    wrap(d, <NewSessionChat cwd="/Users/me/dev/Code-Gremlin" onCreated={() => {}} />);
    await settle();
    fireEvent.click(roleButton("Кодер"));
    expect((screen.getByRole("menuitemradio", { name: /Ревьюер/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "задача" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    expect(d.of("create")).toHaveLength(1);
    expect(d.of("create")[0]!.role).toBeUndefined();
  });

  test("screen 20 of a chat: the role next to the mode, the chat's roles", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS, roles: ROLES });
    wrap(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    fireEvent.click(roleButton("Собеседник"));
    expect(screen.getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual(["СобеседникОписание Собеседник", "PMОписание PM", "ДизайнерОписание Дизайнер"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Дизайнер/ }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "нарисуй" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("create")).toMatchObject([{ chat: true, role: "designer" }]);
  });

  test("a refused role on create says why", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS, roles: ROLES });
    wrap(d, <NewSessionChat cwd="/Users/me/dev/Code-Gremlin" onCreated={() => {}} />);
    await settle();
    fireEvent.click(roleButton("Кодер"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Ревьюер/ }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "задача" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "role_unavailable", params: { role: "reviewer", reason: "small_model", window: 16384, minWindow: 32768 } });
    await settle();
    expect(screen.getByText("Эта роль требует модель с окном от 32K: выберите другую роль или модель")).toBeTruthy();
  });

  test("screen 20 of a project before its folder: the code roles", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS, roles: ROLES });
    wrap(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    expect(roleButton("Кодер")).toBeTruthy();
  });

  test("an old daemon without roles: no field, no button, no role in create", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS, protocolVersion: 45 });
    wrap(d, <NewSessionChat cwd="/Users/me/dev/Code-Gremlin" onCreated={() => {}} />);
    await settle();
    expect(screen.queryByText("Роль")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Роль:/ })).toBeNull();
  });
});

// ROLE-204 in the window: a role from the user's words. The transcript line «Роль: X (по вашей просьбе)» (ru and en),
// and the daemon's ask before the turn for a role with more rights: «Стать Кодером по вашей просьбе?» with the words
// that asked, Да / Нет as `roleSwitchReply`, at the end of the transcript (no call stands for it).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { ChatMessage, ModelInfo, RoleInfo, RoleSwitchRequest, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";
import { useRoleChange } from "./SessionRole";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const MODELS: ModelInfo[] = [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }];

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
  role("reviewer", "Ревьюер", "Reviewer", ["code", "scratch", "chip"], { largeModel: true, writes: "none" }),
  role("pm", "PM", "PM", ["chat", "code", "scratch", "chip"], { writes: "plan" }),
];

const REQUEST: RoleSwitchRequest = { id: "r1", toolCallId: "", from: "reviewer", to: "coder", reason: "поправь", at: 3, source: "words" };
// A finished turn; the user's message that asks for the Coder's work waits (the daemon's `waiting`, codex round 2)
// while the card asks: it enters the transcript only when the turn goes on.
const ASKING: ChatMessage[] = [
  { role: "user", text: "Проверь модуль", timestamp: 1 },
  { role: "assistant", text: "Нашёл две ошибки", thinking: "", toolCalls: [], timestamp: 2 },
];
const WAITING: ChatMessage[] = [{ role: "user", text: "поправь баг в парсере", timestamp: 3 }];
const waiting = (over: Partial<SessionMeta> = {}) => session({ role: "reviewer", status: "waiting", roleSwitchRequest: REQUEST, ...over });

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
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mountSession(d: FakeDaemon, lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
}

const card = (name = "Смена роли по вашей просьбе") => screen.queryByRole("group", { name });

describe("the transcript line", () => {
  test("«Роль: Ревьюер (по вашей просьбе)» in Russian", async () => {
    const messages: ChatMessage[] = [
      { role: "roleChange", from: "coder", to: "reviewer", reason: "words", timestamp: 1 },
      { role: "user", text: "сделай ревью PR", timestamp: 2 },
    ];
    const d = new FakeDaemon({ sessions: [session({ role: "reviewer" })], models: MODELS, roles: ROLES, messages: { s1: messages } });
    await mountSession(d);
    expect(screen.getByRole("separator", { name: "Роль: Ревьюер (по вашей просьбе)" })).toBeTruthy();
  });

  test("«Role: Reviewer (as you asked)» in English", async () => {
    const messages: ChatMessage[] = [
      { role: "roleChange", from: "coder", to: "reviewer", reason: "words", timestamp: 1 },
      { role: "user", text: "review this PR", timestamp: 2 },
    ];
    const d = new FakeDaemon({ sessions: [session({ role: "reviewer" })], models: MODELS, roles: ROLES, messages: { s1: messages } });
    await mountSession(d, "en");
    expect(screen.getByRole("separator", { name: "Role: Reviewer (as you asked)" })).toBeTruthy();
  });
});

describe("the ask before the turn", () => {
  test("names the role and the words that asked; Да sends yes; the sidebar says what it waits for", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING }, waiting: { s1: WAITING } });
    await mountSession(d);
    const c = card()!;
    expect(c).toBeTruthy();
    expect(c.textContent).toContain("Стать Кодером по вашей просьбе?");
    expect(c.textContent).toContain("Из сообщения: «поправь»");
    expect(c.textContent).not.toContain("Агент");
    // No call stands for it: the card ends the transcript, after the waiting message that asked.
    const text = document.body.textContent ?? "";
    expect(text.indexOf("поправь баг в парсере")).toBeLessThan(text.indexOf("Стать Кодером по вашей просьбе?"));
    expect(screen.getByText("Ждёт ответа: стать Кодером")).toBeTruthy();
    fireEvent.click(within(c).getByRole("button", { name: "Да" }));
    expect(d.of("roleSwitchReply").map((m) => [m.id, m.requestId, m.decision])).toEqual([["s1", "r1", "yes"]]);
    await d.push({ t: "roleSwitchResolved", id: "s1", requestId: "r1", outcome: "yes" });
    await d.push({ t: "session", session: session({ role: "coder", status: "running" }) });
    expect(card()).toBeNull();
  });

  test("in English", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING }, waiting: { s1: WAITING } });
    await mountSession(d, "en");
    const c = card("Role change you asked for")!;
    expect(c.textContent).toContain("Work as Coder, as your message asks?");
    expect(c.textContent).toContain("From your message: «поправь»");
  });
});

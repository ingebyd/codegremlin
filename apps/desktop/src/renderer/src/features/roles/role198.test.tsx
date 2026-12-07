// ROLE-198 in the window: the agent's request for a wider role is a card «Агент предлагает стать Кодером» with its
// reason and Да / Нет (in place of its `role_switch` row, the sidebar says what it waits for); an answer goes as
// `roleSwitchReply`; a request gone by then is not an error; the transcript line «Роль: X (агент: причина)» and the
// coming role's tooltip with the agent's reason; an old daemon (before protocol 47) shows no card.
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

const REASON = "Нашёл ошибку, нужно править код";
const REQUEST: RoleSwitchRequest = { id: "r1", toolCallId: "c1", from: "reviewer", to: "coder", reason: REASON, at: 2 };
// The turn under way: the agent's `role_switch` call, not answered yet.
const ASKING: ChatMessage[] = [
  { role: "user", text: "Проверь модуль", timestamp: 1 },
  { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "role_switch", args: { role: "coder", reason: REASON } }], timestamp: 2 },
];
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

const card = () => screen.queryByRole("group", { name: "Агент предлагает сменить роль" });
const button = (name: string) => within(card()!).getByRole("button", { name }) as HTMLButtonElement;

describe("the role switch card", () => {
  test("shows the role and the reason in place of the call's row; the sidebar says what the session waits for", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d);
    const c = card()!;
    expect(c).toBeTruthy();
    expect(c.textContent).toContain("Агент предлагает стать Кодером");
    expect(c.textContent).toContain(REASON);
    expect(button("Да").disabled).toBe(false);
    expect(button("Нет").disabled).toBe(false);
    // No «Всегда»: each switch is asked.
    expect(within(c).queryByRole("button", { name: "Всегда" })).toBeNull();
    // The card stands for its call: no `role_switch` row while it waits.
    expect(screen.queryByText("role_switch")).toBeNull();
    expect(screen.getByText("Ждёт ответа: стать Кодером")).toBeTruthy();
  });

  test("Да sends yes once; the card goes when the daemon resolves it", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d);
    fireEvent.click(button("Да"));
    expect(d.of("roleSwitchReply").map((m) => [m.id, m.requestId, m.decision])).toEqual([["s1", "r1", "yes"]]);
    // On its way: the buttons wait.
    expect(button("Да").disabled).toBe(true);
    fireEvent.click(button("Нет"));
    expect(d.of("roleSwitchReply")).toHaveLength(1);
    await d.push({ t: "roleSwitchResolved", id: "s1", requestId: "r1", outcome: "yes" });
    await d.push({ t: "session", session: session({ role: "reviewer", pendingRole: "coder", pendingRoleReason: REASON, status: "running" }) });
    expect(card()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("Нет sends no", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d);
    fireEvent.click(button("Нет"));
    expect(d.of("roleSwitchReply").map((m) => m.decision)).toEqual(["no"]);
    await d.push({ t: "roleSwitchResolved", id: "s1", requestId: "r1", outcome: "no" });
    await d.push({ t: "session", session: session({ role: "reviewer", status: "running" }) });
    expect(card()).toBeNull();
  });

  test("a request gone by the time of the answer is not an error: the card just goes", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d);
    fireEvent.click(button("Да"));
    await d.push({ t: "error", reqId: d.of("roleSwitchReply")[0]!.reqId, code: "role_switch_request_gone", params: { id: "s1", requestId: "r1" } });
    expect(screen.queryByRole("alert")).toBeNull();
    // Stopped elsewhere: the turn ended with it.
    await d.push({ t: "roleSwitchResolved", id: "s1", requestId: "r1", outcome: "aborted" });
    await d.push({ t: "session", session: session({ role: "reviewer", status: "stopped" }) });
    expect(card()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("another failure says so in the card, and the buttons come back", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d);
    fireEvent.click(button("Да"));
    await d.push({ t: "error", reqId: d.of("roleSwitchReply")[0]!.reqId, code: "invalid_message" });
    expect(within(card()!).getByRole("alert").textContent).toBe("Ответ не принят (invalid_message)");
    expect(button("Да").disabled).toBe(false);
  });

  test("later calls of the same reply wait with the card: no row says the agent already works on them", async () => {
    const two: ChatMessage[] = [
      ASKING[0]!,
      { ...ASKING[1]!, toolCalls: [{ id: "c1", name: "role_switch", args: { role: "coder", reason: REASON } }, { id: "c2", name: "bash", args: { command: "pnpm add zod" } }, { id: "c3", name: "ask_user", args: { question: "Какой пакет взять?", options: ["zod", "yup"] } }] } as ChatMessage,
    ];
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: two } });
    await mountSession(d);
    expect(card()).toBeTruthy();
    expect(screen.queryByText(/pnpm add zod/)).toBeNull();
    expect(screen.queryByText("Какой пакет взять?")).toBeNull();
  });

  test("later chip launches and chip proposals of the same reply wait with the card too (ROLE-199)", async () => {
    const calls: ChatMessage[] = [
      ASKING[0]!,
      {
        ...ASKING[1]!,
        toolCalls: [
          { id: "c1", name: "role_switch", args: { role: "coder", reason: REASON } },
          { id: "c2", name: "start_task", args: { title: "Чип сборки", brief: "собери ветку" } },
          { id: "c3", name: "propose_chip", args: { title: "Чип на потом", brief: "сделай позже" } },
        ],
      } as ChatMessage,
    ];
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: calls } });
    await mountSession(d);
    expect(card()).toBeTruthy();
    expect(screen.queryByText(/Чип сборки/)).toBeNull();
    expect(screen.queryByText(/Чип на потом/)).toBeNull();
  });

  test("a blank call id (some servers send it): the later chip launch still waits with the card (ROLE-199)", async () => {
    const calls: ChatMessage[] = [
      ASKING[0]!,
      {
        ...ASKING[1]!,
        toolCalls: [
          { id: "", name: "role_switch", args: { role: "coder", reason: REASON } },
          { id: "", name: "start_task", args: { title: "Чип сборки", brief: "собери ветку" } },
        ],
      } as ChatMessage,
    ];
    const d = new FakeDaemon({ sessions: [waiting({ roleSwitchRequest: { ...REQUEST, toolCallId: "" } })], models: MODELS, roles: ROLES, messages: { s1: calls } });
    await mountSession(d);
    expect(card()).toBeTruthy();
    expect(screen.queryByText(/Чип сборки/)).toBeNull();
  });

  test("without the connection the card stays but its buttons wait", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d);
    d.closing();
    await d.drop({});
    expect(card()).toBeTruthy();
    expect(button("Да").disabled).toBe(true);
    fireEvent.click(button("Да"));
    expect(d.of("roleSwitchReply")).toHaveLength(0);
  });

  test("English", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING } });
    await mountSession(d, "en");
    const c = screen.getByRole("group", { name: "The agent suggests another role" });
    expect(c.textContent).toContain("The agent suggests working as Coder");
    expect(within(c).getByRole("button", { name: "Yes" })).toBeTruthy();
    expect(within(c).getByRole("button", { name: "No" })).toBeTruthy();
    expect(screen.getByText("Waiting for an answer: work as Coder")).toBeTruthy();
  });

  test("an old daemon (protocol 46): no card, nothing sent", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], models: MODELS, roles: ROLES, messages: { s1: ASKING }, protocolVersion: 46 });
    await mountSession(d);
    expect(card()).toBeNull();
    expect(screen.queryByText(/Агент предлагает/)).toBeNull();
    expect(d.of("roleSwitchReply")).toHaveLength(0);
  });
});

describe("the agent's role in the transcript and the picker", () => {
  test("the line «Роль: X (агент: причина)»; other changes keep their line", async () => {
    const messages: ChatMessage[] = [
      { role: "user", text: "Посмотри код", timestamp: 1 },
      { role: "roleChange", from: "coder", to: "reviewer", reason: "agent", agentReason: "Только смотрю код", timestamp: 2 },
      { role: "user", text: "Дальше", timestamp: 3 },
      { role: "roleChange", from: "reviewer", to: "coder", reason: "user", timestamp: 4 },
    ];
    const d = new FakeDaemon({ sessions: [session({ role: "coder" })], models: MODELS, roles: ROLES, messages: { s1: messages } });
    await mountSession(d);
    expect(screen.getByRole("separator", { name: "Роль: Ревьюер (агент: Только смотрю код)" })).toBeTruthy();
    expect(screen.getByRole("separator", { name: "Роль: Кодер" })).toBeTruthy();
  });

  test("the coming role the agent asked for says why in its tooltip", async () => {
    const d = new FakeDaemon({ sessions: [session({ role: "reviewer", pendingRole: "coder", pendingRoleReason: REASON, status: "running" })], models: MODELS, roles: ROLES });
    await mountSession(d);
    expect((screen.getByRole("button", { name: "Роль: Кодер" }) as HTMLButtonElement).title).toBe(`Со следующего хода: Кодер (агент: ${REASON})`);
  });
});

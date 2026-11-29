// CONN-040: «Профили моделей» and «Правила Авто» in the window, wired to the daemon client.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ModelProfileDefaults, PermissionRulesState, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { profileModel, resetConnectionsUi } from "./connections/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { settingsActions, useSettingsStore } from "./settingsStore";

const RULES: PermissionRulesState = {
  defaultMode: "auto",
  auto: { allow: ["ls", "git status"], deny: ["rm -rf", "git push"] },
  projects: [{ project: "/Users/me/dev/Code-Gremlin", rules: [{ id: "r1", kind: "command", prefix: "pnpm add", createdAt: Date.UTC(2026, 10, 22) }] }],
};

const DEFAULTS: ModelProfileDefaults = {
  contextWindow: 65536,
  maxTokens: 8192,
  temperature: null,
  compat: {
    chat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: false,
      supportsStrictMode: false,
      requiresToolResultName: false,
      requiresAssistantAfterToolResult: false,
      requiresThinkingAsText: false,
      requiresReasoningContentOnAssistantMessages: false,
      sendSessionAffinityHeaders: false,
      supportsLongCacheRetention: false,
      sendPromptCacheKey: false,
      maxTokensField: "max_tokens",
      thinkingFormat: "openai",
    },
  },
  reasoning: false,
  editMode: "edit",
  format: "chat",
  formats: ["chat", "responses", "messages"],
  cacheRetention: "none",
};

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  defaultsActions.load(undefined);
  resetConnectionsUi();
});
afterEach(cleanup);

async function mount() {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }], permissionRules: RULES });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "connections", connections: CONNECTIONS, defaultConnectionId: "local" });
  for (const m of Object.values(MODELS)) await d.push({ t: "connectionModels", ...m });
  return d;
}

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}

async function errorFor(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], code: string, params: Record<string, unknown> = {}) {
  await answer(d, t, { t: "error", code, params });
}

/** Opens «Профили моделей» on llama.app's first model and answers its `profiles.get`. */
async function openProfiles(d: FakeDaemon) {
  act(() => settingsActions.open("profiles"));
  await settle();
  const get = d.of("profiles.get").at(-1)!;
  expect(get).toMatchObject({ connectionId: "local", modelId: "qwen3.8-27b-instruct-q5" });
  await answer(d, "profiles.get", { t: "profile", connectionId: "local", modelId: get.modelId, profile: {}, defaults: DEFAULTS });
}

test("«Профиль модели» of a connection opens the profile of its main model", async () => {
  await mount();
  act(() => defaultsActions.set("model", { connectionId: "local", modelId: "qwen3.8-30b-a3b-q4" }));
  act(() => settingsActions.open("connections"));
  fireEvent.click(screen.getByRole("button", { name: "Профиль модели" }));
  expect(useSettingsStore.getState()).toMatchObject({ section: "profiles", profile: { connectionId: "local", modelId: "qwen3.8-30b-a3b-q4" } });
  expect(screen.getByRole("heading", { name: "Профили моделей" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Модель" }).textContent).toContain("qwen3.8-30b-a3b-q4");
});

test("profileModel: main, then chips, then the loaded model, then the first", () => {
  const scan = MODELS.local!;
  expect(profileModel("local", scan, { main: { connectionId: "local", modelId: "gemma-4-12b-it-q6" } })).toBe("gemma-4-12b-it-q6");
  expect(profileModel("local", scan, { main: { connectionId: "other", modelId: "x" }, chips: { connectionId: "local", modelId: "qwen3.8-30b-a3b-q4" } })).toBe(
    "qwen3.8-30b-a3b-q4",
  );
  expect(profileModel("local", scan, {})).toBe("qwen3.8-27b-instruct-q5");
  expect(profileModel("lmstudio", MODELS.lmstudio, {})).toBeUndefined();
});

test("a profile field: the default as placeholder, a typed value saved on Enter, «Сбросить» back to the default", async () => {
  const d = await mount();
  await openProfiles(d);
  const ctx = screen.getByLabelText("Размер контекста") as HTMLInputElement;
  expect(ctx.placeholder).toBe("65536");
  expect(hintOf(ctx)).toMatch(/^по умолчанию 65\s536$/);
  fireEvent.change(ctx, { target: { value: "32768" } });
  fireEvent.keyDown(ctx, { key: "Enter" });
  expect(d.of("profiles.set").at(-1)).toMatchObject({ connectionId: "local", modelId: "qwen3.8-27b-instruct-q5", changes: { contextWindow: 32768 } });
  await answer(d, "profiles.set", { t: "profile", connectionId: "local", modelId: "qwen3.8-27b-instruct-q5", profile: { contextWindow: 32768 }, defaults: DEFAULTS });
  await d.push({ t: "profiles", profiles: [{ connectionId: "local", modelId: "qwen3.8-27b-instruct-q5", profile: { contextWindow: 32768 } }] });
  expect((screen.getByLabelText("Размер контекста") as HTMLInputElement).value).toBe("32768");
  expect(hintOf(screen.getByRole("button", { name: "Модель" }))).toBe("Есть свои настройки");
  fireEvent.click(screen.getAllByRole("button", { name: "Сбросить" })[0]!);
  expect(d.of("profiles.set").at(-1)).toMatchObject({ changes: { contextWindow: null } });
  // The whole profile.
  fireEvent.click(screen.getByRole("button", { name: "Сбросить профиль" }));
  expect(d.of("profiles.reset").at(-1)).toMatchObject({ connectionId: "local", modelId: "qwen3.8-27b-instruct-q5" });
});

test("a refused field says why under it; a word is not sent", async () => {
  const d = await mount();
  await openProfiles(d);
  const temp = screen.getByLabelText("Температура") as HTMLInputElement;
  fireEvent.change(temp, { target: { value: "тепло" } });
  fireEvent.blur(temp);
  expect(d.of("profiles.set")).toHaveLength(0);
  expect(screen.getByRole("alert").textContent).toBe("Недопустимое значение поля «Температура»");
  fireEvent.change(temp, { target: { value: "3" } });
  fireEvent.blur(temp);
  expect(d.of("profiles.set").at(-1)).toMatchObject({ changes: { temperature: 3 } });
  await errorFor(d, "profiles.set", "profile_invalid", { field: "temperature" });
  expect(screen.getByRole("alert").textContent).toBe("Недопустимое значение поля «Температура»");
  // Reasoning in Chat without a thinking format: the conflict names the other field.
  fireEvent.click(screen.getByRole("switch", { name: "Размышления" }));
  expect(d.of("profiles.set").at(-1)).toMatchObject({ changes: { reasoning: true } });
  await errorFor(d, "profiles.set", "profile_invalid", { field: "reasoning", conflict: "compat.supportsReasoningEffort" });
  expect(screen.getAllByRole("alert").map((x) => x.textContent)).toContain("Не сочетается с «supportsReasoningEffort»");
  // Emptying the refused number takes its error away (nothing stored, nothing sent).
  const sets = d.of("profiles.set").length;
  fireEvent.change(temp, { target: { value: "" } });
  fireEvent.blur(temp);
  expect(d.of("profiles.set")).toHaveLength(sets);
  expect(screen.getAllByRole("alert").map((x) => x.textContent)).not.toContain("Недопустимое значение поля «Температура»");
});

test("a model not served yet can get a profile; an error about `compat` as a whole is said above the fields", async () => {
  const d = await mount();
  await d.push({ t: "connectionModels", ...MODELS.local!, models: [...MODELS.local!.models, { id: "cold", contextWindow: 8192, servable: false }, { id: "embed", contextWindow: 8192, type: "embedding" }] });
  await openProfiles(d);
  fireEvent.click(screen.getByRole("button", { name: "Модель" }));
  const items = screen.getAllByRole("menuitem").map((x) => x.textContent);
  expect(items).toContain("cold");
  expect(items).not.toContain("embed");
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.click(screen.getByRole("switch", { name: "supportsStore" }));
  await errorFor(d, "profiles.set", "profile_invalid", { field: "compat", conflict: "reasoning" });
  expect(screen.getAllByRole("alert").map((x) => x.textContent)).toContain("Не сочетается с «Размышления»");
});

test("compat flags of the format in effect; cloud cache only on a cloud connection", async () => {
  const d = await mount();
  await openProfiles(d);
  expect(screen.getByText("Совместимость pi · OpenAI Chat")).toBeTruthy();
  fireEvent.click(screen.getByRole("switch", { name: "supportsDeveloperRole" }));
  expect(d.of("profiles.set").at(-1)).toMatchObject({ changes: { compat: { supportsDeveloperRole: true } } });
  expect(screen.queryByText("Кеш промпта")).toBeNull();
  // Another connection: its first model.
  fireEvent.click(screen.getByRole("button", { name: "Подключение" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Anthropic API" }));
  await settle();
  expect(d.of("profiles.get").at(-1)).toMatchObject({ connectionId: "anthropic", modelId: "claude-sonnet-5-5" });
  await answer(d, "profiles.get", {
    t: "profile",
    connectionId: "anthropic",
    modelId: "claude-sonnet-5-5",
    profile: {},
    defaults: { ...DEFAULTS, compat: { messages: { supportsEagerToolInputStreaming: true, supportsLongCacheRetention: true } }, format: "messages", formats: ["messages"], cacheRetention: "short" },
  });
  expect(screen.getByText("Кеш промпта")).toBeTruthy();
  expect(screen.getByText("Совместимость pi · Anthropic Messages")).toBeTruthy();
});

test("«Правила Авто»: lists, add and remove, project rules, an invalid pattern", async () => {
  const d = await mount();
  act(() => settingsActions.open("autoRules"));
  const allow = screen.getByRole("list", { name: "Разрешено без вопросов" });
  expect(within(allow).getAllByRole("listitem").map((x) => x.textContent)).toEqual(["ls", "git status"]);
  const field = screen.getByLabelText("Добавить разрешённую команду");
  fireEvent.change(field, { target: { value: "  npm   run lint " } });
  fireEvent.submit(field.closest("form")!);
  expect(d.of("permissions.addAutoRule").at(-1)).toMatchObject({ list: "allow", pattern: "npm run lint" });
  // Typed while the add is pending: kept when it succeeds.
  fireEvent.change(field, { target: { value: "make check" } });
  await answer(d, "permissions.addAutoRule", { t: "permissionRules", rules: { ...RULES, auto: { ...RULES.auto, allow: [...RULES.auto.allow, "npm run lint"] } } });
  await settle();
  expect(within(screen.getByRole("list", { name: "Разрешено без вопросов" })).getByText("npm run lint")).toBeTruthy();
  expect((field as HTMLInputElement).value).toBe("make check");

  fireEvent.click(screen.getByRole("tab", { name: /Всегда спрашивать/ }));
  const deny = screen.getByLabelText("Добавить опасную команду");
  fireEvent.change(deny, { target: { value: "rm $HOME" } });
  fireEvent.submit(deny.closest("form")!);
  await errorFor(d, "permissions.addAutoRule", "invalid_rule", { pattern: "rm $HOME" });
  await settle();
  expect(screen.getByRole("alert").textContent).toContain("без кавычек");
  expect((deny as HTMLInputElement).value).toBe("rm $HOME");

  fireEvent.click(screen.getByRole("button", { name: "Удалить «git push»" }));
  expect(d.of("permissions.removeAutoRule").at(-1)).toMatchObject({ list: "deny", pattern: "git push" });

  const project = screen.getByRole("list", { name: "Code-Gremlin" });
  expect(within(project).getByText("pnpm add")).toBeTruthy();
  fireEvent.click(within(project).getByRole("button", { name: "Удалить «pnpm add»" }));
  expect(d.of("permissions.removeProjectRule").at(-1)).toMatchObject({ project: "/Users/me/dev/Code-Gremlin", ruleId: "r1" });
  // The daemon's broadcast (a «Всегда» in a session, or the removal) shows at once.
  await d.push({ t: "permissionRules", rules: { ...RULES, projects: [] } });
  expect(screen.queryByRole("list", { name: "Code-Gremlin" })).toBeNull();
  expect(screen.getByText("Правил пока нет")).toBeTruthy();

  // The default mode is set in «Подключения / По умолчанию».
  fireEvent.click(screen.getByRole("button", { name: "Подключения / По умолчанию" }));
  expect(useSettingsStore.getState().section).toBe("connections");
});

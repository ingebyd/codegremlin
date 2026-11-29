// CONN-040: the model menu by connection (DESIGN-SPEC 7.5, 10) and a new session on another connection.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ConnectionInfo, ConnectionModels, ServerMessage } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { defaultsActions } from "@/features/settings/defaults/defaultsStore";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { buildCatalog, lastUsedModel, type CatalogInput } from "./catalog";
import { useNewSessionDraft } from "./draft";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { NewSessionChat, resetFirstLaunchMenu } from "./NewSessionChat";
import { SessionComposer } from "./SessionComposer";

const i18n = createI18n("ru");
const t = i18n.t.bind(i18n);

const input = (over: Partial<CatalogInput> = {}): CatalogInput => ({
  connections: { loaded: true, list: CONNECTIONS, defaultConnectionId: "local" },
  scans: MODELS,
  discovery: { loaded: true, servers: [], hints: [] },
  models: { loaded: true, models: [], defaultModel: null, llmUrl: "http://127.0.0.1:9931/v1", llmOnline: true },
  ...over,
});

describe("buildCatalog", () => {
  test("one group per connection: models with context, off servers and cloud without a key with hints", () => {
    const c = buildCatalog(t, input());
    expect(c.legacy).toBe(false);
    const [local, lmstudio, anthropic, openrouter] = c.groups;
    expect(local).toMatchObject({ id: "local", name: "llama.app", state: "online", address: "127.0.0.1:9931" });
    expect(local!.models.map((m) => m.id)).toEqual(["qwen3.8-27b-instruct-q5", "qwen3.8-30b-a3b-q4", "gemma-4-12b-it-q6"]);
    expect(lmstudio).toMatchObject({ state: "off", hint: "Включите сервер в LM Studio, и его модели появятся здесь" });
    expect(anthropic).toMatchObject({ state: "online", address: "api.anthropic.com" });
    expect(openrouter).toMatchObject({ state: "off", meta: "нет ключа" });
    expect(c.find({ connectionId: "anthropic", modelId: "claude-sonnet-5-5" })?.entry.name).toBe("Anthropic API");
    expect(c.find({ connectionId: "lmstudio", modelId: "x" })).toBeNull();
    expect(c.connection("gone")).toEqual({ name: "gone", online: false });
  });

  test("embedding and not served models are left out; found servers and installed ones that are off follow", () => {
    const scans: Record<string, ConnectionModels> = {
      ...MODELS,
      local: { ...MODELS.local!, models: [...MODELS.local!.models, { id: "embed", contextWindow: 8192, type: "embedding" }, { id: "cold", contextWindow: 8192, servable: false }] },
    };
    const c = buildCatalog(
      t,
      input({
        scans,
        discovery: {
          loaded: true,
          servers: [{ url: "http://127.0.0.1:11434/v1", port: 11434, type: "openai-compatible", server: "ollama", modelCount: 3 }],
          // Port 1234 is the LM Studio connection already: no second group for it.
          hints: [
            { code: "lmstudio_server_off", params: { port: 1234 } },
            { code: "llama_app_off", params: { port: 9932 } },
          ],
        },
      }),
    );
    expect(c.groups[0]!.models.map((m) => m.id)).not.toContain("embed");
    expect(c.groups[0]!.models.map((m) => m.id)).not.toContain("cold");
    expect(c.groups.slice(4)).toMatchObject([
      { name: "Ollama", state: "online", hint: "Сервер найден. Добавьте подключение, чтобы выбрать его модели" },
      { name: "llama.app", state: "off" },
    ]);
  });

  test("a daemon from before M4: one group from `models`", () => {
    const c = buildCatalog(
      t,
      input({
        connections: { loaded: false, list: [], defaultConnectionId: null },
        models: { loaded: true, models: [{ id: "q", contextWindow: 65536 }], defaultModel: "q", llmUrl: "http://127.0.0.1:9931/v1", llmOnline: true },
      }),
    );
    expect(c.legacy).toBe(true);
    expect(c.groups).toMatchObject([{ id: "local", name: "llama.app", state: "online" }]);
    expect(c.find({ connectionId: "whatever", modelId: "q" })?.model.id).toBe("q");
  });

  test("a connection not scanned yet is «checking»: no models (not even the daemon's `models`), its references pending", () => {
    const c = buildCatalog(
      t,
      input({ scans: {}, models: { loaded: true, models: [{ id: "q", contextWindow: 65536 }], defaultModel: "q", llmUrl: "http://127.0.0.1:9931/v1", llmOnline: true } }),
    );
    expect(c.groups[0]).toMatchObject({ id: "local", models: [], hint: "Проверяем сервер…" });
    expect(c.find({ connectionId: "local", modelId: "q" })).toBeNull();
    expect(c.pending({ connectionId: "local", modelId: "q" })).toBe(true);
    expect(buildCatalog(t, input()).pending({ connectionId: "local", modelId: "q" })).toBe(false);
  });

  test("a cloud provider that fails without `auth_required` is not answering, not a key problem", () => {
    const failing: ConnectionModels = { id: "anthropic", online: false, reachable: true, canLoad: false, models: [] };
    const c = buildCatalog(t, input({ scans: { ...MODELS, anthropic: failing } }));
    expect(c.groups[2]).toMatchObject({ state: "off", meta: "не отвечает", hint: "Провайдер не отвечает. Проверьте сеть и адрес подключения" });
    const auth = buildCatalog(t, input({ scans: { ...MODELS, anthropic: { ...failing, hint: { code: "auth_required" } } } }));
    expect(auth.groups[2]).toMatchObject({ meta: "нужен ключ" });
  });

  test("the last used model only while its connection lists it", () => {
    const c = buildCatalog(t, input());
    const s = session({ model: { connectionId: "anthropic", modelId: "claude-sonnet-5-5" } });
    expect(lastUsedModel([s], c)).toEqual({ connectionId: "anthropic", modelId: "claude-sonnet-5-5" });
    expect(lastUsedModel([session({ model: { connectionId: "lmstudio", modelId: "x" } })], c)).toBeNull();
  });
});

function mount(d: FakeDaemon, node: ReactNode) {
  return render(
    <I18nextProvider i18n={i18n}>
      <DaemonProvider client={d.client}>{node}</DaemonProvider>
    </I18nextProvider>,
  );
}

async function withConnections(d: FakeDaemon, list: ConnectionInfo[] = CONNECTIONS) {
  await d.push({ t: "connections", connections: list, defaultConnectionId: "local" });
  for (const m of Object.values(MODELS)) await d.push({ t: "connectionModels", ...m } as ServerMessage);
}

beforeEach(() => {
  resetFirstLaunchMenu();
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  defaultsActions.load(undefined);
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  Object.defineProperty(window, "agent", { configurable: true, value: { homeDir: "/Users/me", pickFolder: async () => "/Users/me/dev/Code-Gremlin" } });
});
afterEach(cleanup);

describe("the model menu by connection", () => {
  test("first launch: groups by connection; a model of another connection starts the session there", async () => {
    const d = new FakeDaemon({ models: [] });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    await withConnections(d);
    // First launch: the list is open by itself.
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["llama.app", "LM Studio", "Anthropic API", "OpenRouter"]);
    expect(within(menu).getByText("нет ключа")).toBeTruthy();
    fireEvent.click(within(within(menu).getByRole("group", { name: "Anthropic API" })).getByRole("menuitem", { name: /claude-sonnet-5-5/ }));
    expect(screen.getByRole("button", { name: /claude-sonnet-5-5/ }).textContent).toContain("Anthropic API");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Сделай" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(d.of("create").at(-1)).toMatchObject({ model: "claude-sonnet-5-5", connectionId: "anthropic" });
  });

  test("«Найти серверы снова» searches and scans the local connections; «Добавить подключение» opens the settings", async () => {
    const d = new FakeDaemon({ models: [] });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    await withConnections(d);
    // First launch: the list is open by itself.
    fireEvent.click(screen.getByRole("menuitem", { name: "Найти серверы снова" }));
    expect(d.of("discovery.scan")).toHaveLength(1);
    expect(d.of("connections.models").map((m) => m.id)).toEqual(["local", "lmstudio", "anthropic", "openrouter"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Добавить подключение" }));
    expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "connections" });
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => settingsActions.close());
  });

  test("defaults from the settings on any connection; the chip model on its own connection", async () => {
    defaultsActions.load({ model: { connectionId: "anthropic", modelId: "claude-sonnet-5-5" }, chipModel: { connectionId: "local", modelId: "qwen3.8-30b-a3b-q4" } });
    const d = new FakeDaemon({ models: [] });
    mount(d, <NewSessionChat cwd="/Users/me/dev/Code-Gremlin" onCreated={() => {}} />);
    await settle();
    await withConnections(d);
    expect(screen.getByRole("button", { name: /claude-sonnet-5-5/ }).textContent).toContain("Anthropic API");
    expect(screen.getByRole("button", { name: /qwen3.8-30b-a3b-q4/ }).textContent).toContain("llama.app");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Сделай" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    expect(d.of("create").at(-1)).toMatchObject({
      model: "claude-sonnet-5-5",
      connectionId: "anthropic",
      chipModel: "qwen3.8-30b-a3b-q4",
      chipConnectionId: "local",
    });
  });

  test("a saved default waits for its connection's scan: no other model meanwhile", async () => {
    defaultsActions.load({ model: { connectionId: "anthropic", modelId: "claude-sonnet-5-5" } });
    const d = new FakeDaemon({ models: [], sessions: [session({ model: { connectionId: "local", modelId: "gemma-4-12b-it-q6" } })] });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    await d.push({ t: "connections", connections: CONNECTIONS, defaultConnectionId: "local" });
    await d.push({ t: "connectionModels", ...MODELS.local! } as ServerMessage);
    // The last used model is listed, but the saved default's connection is still checking.
    expect(screen.queryByRole("button", { name: /gemma-4-12b-it-q6/ })).toBeNull();
    await d.push({ t: "connectionModels", ...MODELS.anthropic! } as ServerMessage);
    expect(screen.getByRole("button", { name: /claude-sonnet-5-5/ })).toBeTruthy();
  });

  test("the session composer names the session's own connection", async () => {
    const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "anthropic", modelId: "claude-sonnet-5-5" } })] });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    await withConnections(d);
    expect(screen.getByText("claude-sonnet-5-5").closest("button")!.textContent).toContain("Anthropic API");
  });
});

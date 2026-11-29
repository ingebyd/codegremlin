// POLISH-076 (the GUI part of POLISH-072): the profile flag `sendPromptCacheKey` has a label in both
// languages; on a local connection its switch is off and locked with why (a local server never gets the
// cloud cache key); a `profile_invalid` about it with `kind: local` reads as the cloud cache one does.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ModelProfileDefaults, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { resetConnectionsUi } from "./connections/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { ProfilesView, type ProfileConnection, type ProfilesViewProps } from "./profiles/ProfilesView";
import { settingsActions, useSettingsStore } from "./settingsStore";

const CHAT = {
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
} as const;

const defaults = (sendPromptCacheKey: boolean): ModelProfileDefaults => ({
  contextWindow: 65536,
  maxTokens: 8192,
  temperature: null,
  compat: { chat: { ...CHAT, sendPromptCacheKey } },
  reasoning: false,
  editMode: "edit",
  format: "chat",
  formats: ["chat", "responses"],
  cacheRetention: "none",
});

const LOCAL: ProfileConnection = { id: "local", name: "llama.app", kind: "local", models: ["qwen"] };
const CLOUD: ProfileConnection = { id: "proxy", name: "Proxy", kind: "cloud", models: ["gpt-6"] };

afterEach(cleanup);

function view(lang: "ru" | "en", connection: ProfileConnection, over: Partial<ProfilesViewProps> = {}) {
  const changes: unknown[] = [];
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <ProfilesView
        connections={[connection]}
        target={{ connectionId: connection.id, modelId: connection.models[0]! }}
        onTarget={() => {}}
        profile={{}}
        defaults={defaults(false)}
        onChange={(c) => changes.push(c)}
        onResetAll={() => {}}
        {...over}
      />
    </I18nextProvider>,
  );
  return changes;
}

const TEXT = {
  ru: { label: "ключ кеша промпта (prompt_cache_key)", locked: "Локальному серверу ключ кеша не уходит", error: "У локального сервера нет кеша облака", long: "включён длинным кешем" },
  en: { label: "the prompt cache key (prompt_cache_key)", locked: "A local server gets no cache key", error: "A local server has no cloud cache", long: "on with the long cache" },
} as const;


describe.each(["ru", "en"] as const)("sendPromptCacheKey (%s)", (lang) => {
  const tx = TEXT[lang];

  test("a cloud connection: the flag is labelled and can be turned on", () => {
    const changes = view(lang, CLOUD);
    const sw = screen.getByRole("switch", { name: "sendPromptCacheKey" }) as HTMLButtonElement;
    expect(sw.disabled).toBe(false);
    expect(hintOf(sw)).toMatch(new RegExp(tx.label.replace(/[()]/g, "\\$&")));
    expect(hintOf(sw)).not.toMatch(new RegExp(tx.locked));
    fireEvent.click(sw);
    expect(changes).toEqual([{ compat: { sendPromptCacheKey: true } }]);
  });

  test("a local connection: off and locked with why, even with a key stored while it was cloud", () => {
    const changes = view(lang, LOCAL, { profile: { compat: { sendPromptCacheKey: true } } });
    const sw = screen.getByRole("switch", { name: "sendPromptCacheKey" }) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(hintOf(sw)).toMatch(new RegExp(tx.locked));
    fireEvent.click(sw);
    expect(changes).toEqual([]);
    // Other flags of a local connection stay free.
    expect((screen.getByRole("switch", { name: "supportsStore" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("codex round 1: a cloud profile with the long cache its server keeps shows the key on; the first click turns it off", () => {
    const changes = view(lang, CLOUD, { profile: { cacheRetention: "long", compat: { supportsLongCacheRetention: true } } });
    const sw = screen.getByRole("switch", { name: "sendPromptCacheKey" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(hintOf(sw)).toMatch(new RegExp(tx.long));
    fireEvent.click(sw);
    expect(changes).toEqual([{ compat: { sendPromptCacheKey: false } }]);
  });

  test("codex round 1: the long cache without a server that keeps it, or a flag set by hand, is not overridden", () => {
    view(lang, CLOUD, { profile: { cacheRetention: "long" } });
    expect(screen.getByRole("switch", { name: "sendPromptCacheKey" }).getAttribute("aria-checked")).toBe("false");
    cleanup();
    view(lang, CLOUD, { profile: { cacheRetention: "long", compat: { supportsLongCacheRetention: true, sendPromptCacheKey: false } } });
    expect(screen.getByRole("switch", { name: "sendPromptCacheKey" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(new RegExp(tx.long))).toBeNull();
    cleanup();
    // A local connection: locked off whatever the cache settings.
    view(lang, LOCAL, { profile: { cacheRetention: "long", compat: { supportsLongCacheRetention: true } } });
    expect(screen.getByRole("switch", { name: "sendPromptCacheKey" }).getAttribute("aria-checked")).toBe("false");
  });

  test("`profile_invalid` about the flag with `kind: local` reads as the cloud cache error", () => {
    view(lang, CLOUD, { fieldErrors: { "compat.sendPromptCacheKey": { code: "profile_invalid", params: { field: "compat.sendPromptCacheKey", kind: "local" } } } });
    expect(screen.getByRole("alert").textContent).toBe(tx.error);
  });
});

describe("connected: the daemon refuses the key for a connection it knows as local", () => {
  beforeEach(() => {
    useOpenSessionStore.setState({ openSessionId: null });
    useSettingsStore.setState({ open: false, section: "connections", profile: null });
    defaultsActions.load(undefined);
    resetConnectionsUi();
  });

  test("the error is said under the flag's row", async () => {
    const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }] });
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
    await d.push({ t: "connectionModels", id: "openrouter", online: true, reachable: true, canLoad: false, models: [{ id: "openai/gpt-6", contextWindow: 131072 }] } as ServerMessage);
    act(() => settingsActions.openProfile({ connectionId: "openrouter", modelId: "openai/gpt-6" }));
    await settle();
    const get = d.of("profiles.get").at(-1) as { reqId: string; connectionId: string };
    expect(get.connectionId).toBe("openrouter");
    await d.push({ t: "profile", connectionId: "openrouter", modelId: "openai/gpt-6", profile: {}, defaults: defaults(true), reqId: get.reqId } as ServerMessage);
    const sw = screen.getByRole("switch", { name: "sendPromptCacheKey" }) as HTMLButtonElement;
    expect(sw.disabled).toBe(false);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    const set = d.of("profiles.set").at(-1) as { reqId: string; changes: unknown };
    expect(set.changes).toEqual({ compat: { sendPromptCacheKey: false } });
    await d.push({ t: "error", code: "profile_invalid", params: { field: "compat.sendPromptCacheKey", kind: "local" }, reqId: set.reqId } as ServerMessage);
    expect(screen.getByRole("alert").textContent).toBe("У локального сервера нет кеша облака");
  });
});

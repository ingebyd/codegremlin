// CONN-039 stand screens: the settings with «Подключения» (screen 5) and the other sections. Fixtures
// repeat the design's servers: llama.app expanded with three models, LM Studio off with its hint,
// Anthropic with a key, OpenRouter without one.
import type { ReactNode } from "react";
import type { ConnectionInfo, ConnectionModels, ModelInfo, ModelProfileDefaults, PermissionRulesState } from "@code-gremlin/client";
import { ConnectionsView, type ConnectionsViewProps } from "@/features/settings/connections/ConnectionsView";
import { DefaultsView } from "@/features/settings/defaults/DefaultsView";
import { AutoRulesView } from "@/features/settings/autoRules/AutoRulesView";
import { ProfilesView, type ProfileConnection } from "@/features/settings/profiles/ProfilesView";
import { GeneralSection, NotificationsSection } from "@/features/settings/sections";
import { SettingsCard } from "@/features/settings/SettingsCard";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import type { SettingsSection } from "@/features/settings/settingsStore";
import { WindowLayer } from "@/features/sidebar/WindowLayer";
import { AppShell } from "@/shell/AppShell";
import type { StandScreen } from "../types";

const noop = () => {};

const conn = (c: Partial<ConnectionInfo> & Pick<ConnectionInfo, "id" | "type" | "displayName" | "url" | "kind" | "limit">): ConnectionInfo => ({
  format: "chat",
  formats: ["chat", "responses", "messages"],
  hasKey: false,
  ...c,
});

export const CONNECTIONS: ConnectionInfo[] = [
  conn({ id: "local", type: "llama.app", displayName: "llama.app", url: "http://127.0.0.1:9931/v1", kind: "local", limit: 2 }),
  conn({ id: "lmstudio", type: "lmstudio", displayName: "LM Studio", url: "http://127.0.0.1:1234/v1", kind: "local", limit: 2 }),
  conn({
    id: "anthropic",
    type: "anthropic",
    displayName: "Anthropic API",
    url: "https://api.anthropic.com",
    kind: "cloud",
    limit: 8,
    hasKey: true,
    format: "messages",
    formats: ["messages"],
  }),
  conn({ id: "openrouter", type: "openai-compatible", name: "OpenRouter", displayName: "OpenRouter", url: "https://openrouter.ai/api/v1", kind: "cloud", limit: 8 }),
];

const model = (id: string, k: number, loaded: boolean, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id,
  contextWindow: k * 1024,
  contextKnown: true,
  loaded,
  ...extra,
});

export const MODELS: Record<string, ConnectionModels> = {
  local: {
    id: "local",
    online: true,
    reachable: true,
    canLoad: false,
    models: [
      // llama.app reports neither size nor quantization, as on screen 5.
      model("qwen3.8-27b-instruct-q5", 64, true, { capabilities: { vision: false } }),
      model("qwen3.8-30b-a3b-q4", 128, false, { capabilities: { vision: false } }),
      model("gemma-4-12b-it-q6", 32, false, { capabilities: { vision: true } }),
    ],
  },
  lmstudio: { id: "lmstudio", online: false, reachable: false, canLoad: true, models: [], hint: { code: "lmstudio_server_off", params: { port: 1234 } } },
  anthropic: { id: "anthropic", online: true, reachable: true, canLoad: false, models: [model("claude-sonnet-5-5", 195.3125, false)] },
  openrouter: { id: "openrouter", online: false, reachable: false, canLoad: false, models: [] },
};

export function connectionsProps(over: Partial<ConnectionsViewProps> = {}): ConnectionsViewProps {
  return {
    connections: CONNECTIONS,
    models: MODELS,
    found: [],
    hints: [],
    expanded: new Set(["local"]),
    roles: { main: { connectionId: "local", modelId: "qwen3.8-27b-instruct-q5" }, chips: { connectionId: "local", modelId: "qwen3.8-30b-a3b-q4" } },
    onToggle: noop,
    onFindServers: noop,
    onAddManual: noop,
    onAddFound: noop,
    onRefresh: noop,
    onProfile: noop,
    onLimit: noop,
    onLoad: noop,
    onUnload: noop,
    ...over,
  };
}

export function SettingsWindow({ section = "connections", children }: { section?: SettingsSection; children: ReactNode }) {
  return (
    <WindowLayer>
      <AppShell
        sidebar={<SettingsSidebar section={section} onSelect={noop} onBack={noop} daemon={{ version: "0.1.0", pid: 48213 }} />}
        chat={<SettingsCard>{children}</SettingsCard>}
      />
    </WindowLayer>
  );
}

/** The defaults of screen 5: short model ids, as the design writes them there. */
export function Defaults() {
  return (
    <DefaultsView
      choices={[{ connectionId: "local", connectionName: "llama.app", models: ["qwen3.8-27b", "qwen3.8-30b-a3b"] }]}
      model={{ connectionId: "local", modelId: "qwen3.8-27b" }}
      chipModel={{ connectionId: "local", modelId: "qwen3.8-30b-a3b" }}
      mode="auto"
      onModel={noop}
      onChipModel={noop}
      onMode={noop}
    />
  );
}

export const settingsScreens: StandScreen[] = [
  {
    id: "settings-5",
    title: "Настройки: подключения (экран 5)",
    task: "CONN-039",
    preview: "5-settings",
    render: () => (
      <SettingsWindow>
        <ConnectionsView {...connectionsProps({ defaults: <Defaults /> })} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-general",
    title: "Настройки: общие (нет в макете)",
    task: "CONN-039",
    render: () => (
      <SettingsWindow section="general">
        <GeneralSection version="0.1.0" language="system" systemLanguage="ru" onLanguage={() => {}} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-updates",
    title: "Настройки: общие, обновление скачано (нет в макете)",
    task: "REL-129",
    render: () => (
      <SettingsWindow section="general">
        <GeneralSection
          version="0.2.0"
          language="system"
          systemLanguage="ru"
          onLanguage={() => {}}
          updates={{ update: { state: "ready", version: "0.3.0" }, auto: true, onAuto: () => {}, onCheck: () => {}, onInstall: () => {} }}
        />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-notifications",
    title: "Настройки: уведомления (нет в макете)",
    task: "CONN-039",
    render: () => (
      <SettingsWindow section="notifications">
        <NotificationsSection />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-profiles",
    title: "Настройки: профиль локальной модели (нет в макете, CONN-040)",
    task: "CONN-040",
    render: () => (
      <SettingsWindow section="profiles">
        <ProfilesView
          connections={PROFILE_CONNECTIONS}
          target={{ connectionId: "local", modelId: "qwen3.8-27b-instruct-q5" }}
          profile={{ maxTokens: 16384, reasoning: true, compat: { thinkingFormat: "qwen-chat-template" } }}
          defaults={LOCAL_DEFAULTS}
          fieldErrors={{ temperature: { code: "profile_invalid", params: { field: "temperature" } } }}
          onTarget={noop}
          onChange={noop}
          onResetAll={noop}
        />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-profiles-cloud",
    title: "Настройки: профиль облачной модели (нет в макете, CONN-040)",
    task: "CONN-040",
    render: () => (
      <SettingsWindow section="profiles">
        <ProfilesView
          connections={PROFILE_CONNECTIONS}
          target={{ connectionId: "anthropic", modelId: "claude-sonnet-5-5" }}
          profile={{ cacheRetention: "long" }}
          defaults={CLOUD_DEFAULTS}
          onTarget={noop}
          onChange={noop}
          onResetAll={noop}
        />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-auto-rules",
    title: "Настройки: правила Авто (нет в макете, CONN-040)",
    task: "CONN-040",
    render: () => (
      <SettingsWindow section="autoRules">
        <AutoRulesView rules={RULES} tilde={(p) => p.replace("/Users/me", "~")} onAdd={noop} onRemove={noop} onReset={noop} onRemoveProjectRule={noop} onOpenDefaults={noop} />
      </SettingsWindow>
    ),
  },
];

const PROFILE_CONNECTIONS: ProfileConnection[] = [
  { id: "local", name: "llama.app", kind: "local", models: ["qwen3.8-27b-instruct-q5", "qwen3.8-30b-a3b-q4", "gemma-4-12b-it-q6"] },
  { id: "lmstudio", name: "LM Studio", kind: "local", models: [] },
  { id: "anthropic", name: "Anthropic API", kind: "cloud", models: ["claude-sonnet-5-5", "claude-opus-5-5"] },
];

const LOCAL_DEFAULTS: ModelProfileDefaults = {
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
    responses: { sendSessionIdHeader: false, supportsLongCacheRetention: false },
    messages: { supportsEagerToolInputStreaming: false, supportsLongCacheRetention: false },
  },
  reasoning: false,
  editMode: "edit",
  format: "chat",
  formats: ["chat", "responses", "messages"],
  cacheRetention: "none",
};

const CLOUD_DEFAULTS: ModelProfileDefaults = {
  contextWindow: 200000,
  maxTokens: 32000,
  maxTokensLimit: 64000,
  temperature: null,
  compat: { messages: { supportsEagerToolInputStreaming: true, supportsLongCacheRetention: true } },
  reasoning: false,
  editMode: "edit",
  format: "messages",
  formats: ["messages"],
  cacheRetention: "short",
};

const RULES: PermissionRulesState = {
  defaultMode: "auto",
  auto: {
    allow: ["ls", "cat", "git status", "git diff", "git log", "bun test", "pnpm test", "pnpm -r typecheck", "node scripts/gen.js"],
    deny: ["rm -rf", "sudo", "git push", "git reset --hard", "curl", "wget"],
    defaults: {
      allow: ["ls", "cat", "git status", "git diff", "git log", "bun test", "pnpm test", "pnpm -r typecheck"],
      deny: ["rm -rf", "sudo", "git push", "git reset --hard", "curl", "wget"],
    },
  },
  projects: [
    {
      project: "/Users/me/dev/Code-Gremlin",
      rules: [
        { id: "r1", kind: "command", prefix: "pnpm add", createdAt: Date.UTC(2026, 10, 22, 12) },
        { id: "r2", kind: "edit", createdAt: Date.UTC(2026, 10, 23, 12) },
        { id: "r3", kind: "tool", tool: "script", createdAt: Date.UTC(2026, 10, 24, 12) },
      ],
    },
    { project: "/Users/me/dev/notes", rules: [{ id: "r4", kind: "command", prefix: "make docs", createdAt: Date.UTC(2026, 10, 20, 12) }] },
  ],
};

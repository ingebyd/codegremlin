// COMPACT-059 screen (no preview: built from the transcript's parts): the compaction strip collapsed and
// expanded, a compaction under way and failures by code. The clock is fixed so the seconds hold still.
import type { CompactionInfo } from "@code-gremlin/client";
import { CompactionView, type CompactionViewProps } from "@/features/settings/compaction/CompactionView";
import { ChatCard } from "@/features/chat/ChatCard";
import { ChipDataContext } from "@/features/chips/context";
import { CompactionStrip } from "@/features/compaction/CompactionStrip";
import { TranscriptView, type TranscriptItem } from "@/features/transcript";
import { AppShell } from "@/shell/AppShell";
import type { StandScreen } from "../types";
import { SettingsWindow } from "./settings";

const NOW = Date.UTC(2026, 10, 25, 11, 41, 30);

const AUTO: CompactionInfo = {
  id: "c1",
  method: "summary",
  trigger: "auto",
  tokensBefore: 27904,
  tokensAfter: 6310,
  window: 32768,
  summary:
    "## Что сделано\n- resumeSession в session/resume.ts читает последний снапшот.\n- Тесты worktree и парсер llama.app вынесены в чипы.\n\n## Открыто\n- pnpm add better-sqlite3 ждёт разрешения.",
  kept: 6,
  summarized: 42,
  at: NOW - 600_000,
};

const MANUAL: CompactionInfo = { ...AUTO, id: "c2", trigger: "manual", tokensBefore: 14210, tokensAfter: 5120, kept: 4, summarized: 18, at: NOW - 60_000 };

function Chat({ items }: { items: TranscriptItem[] }) {
  return (
    <ChipDataContext.Provider value={{ sessions: [], sessionId: null, now: NOW }}>
      <AppShell sidebar={<div />} chat={<ChatCard header={null} transcript={<TranscriptView items={items} />} composer={<div style={{ height: 101 }} />} />} />
    </ChipDataContext.Provider>
  );
}

export const compactionScreen: StandScreen = {
  id: "compaction",
  title: "Сжатие контекста: полоса, идёт сжатие, ошибки (НЕТ В МАКЕТЕ)",
  task: "COMPACT-059",
  render: () => (
    <Chat
      items={[
        { kind: "user", key: "u0", text: "Добавь resume сессий в демон" },
        { kind: "compaction", key: "c1", info: AUTO },
        { kind: "text", key: "a0", text: "Продолжаю: подключаю снапшоты к клиенту.", live: false },
        { kind: "custom", key: "c2", node: <CompactionStrip info={MANUAL} defaultExpanded /> },
        { kind: "compactionFailed", key: "f1", failure: { trigger: "auto", method: "summary", error: { code: "compaction_failed", params: { method: "summary", reason: "summary_cut" } }, at: NOW } },
        { kind: "compactionFailed", key: "f2", failure: { trigger: "manual", error: { code: "nothing_to_compact" }, at: NOW } },
        { kind: "compacting", key: "run", trigger: "manual", method: "summary", startedAt: NOW - 12_000 },
      ]}
    />
  ),
};

// COMPACT-060: a Jev compaction (what it removed) and Jev that did not help (the summary did it).
const JEV: CompactionInfo = {
  id: "c3",
  method: "jev",
  trigger: "auto",
  tokensBefore: 28120,
  tokensAfter: 10950,
  window: 32768,
  kept: 9,
  summarized: 23,
  jev: {
    calls: 31,
    kept: 14,
    resultsDropped: 3,
    callsDropped: 14,
    reduction: 61,
    requests: 2,
    usage: { input: 18240, output: 96 },
    dropped: [
      { tool: "read", action: "call", input: '{"path":"packages/daemon/src/session/resume.ts"}' },
      { tool: "bash", action: "call", input: '{"command":"pnpm test --filter daemon 2>&1 | tail -40"}' },
      { tool: "grep", action: "call", input: '{"pattern":"snapshotAt","path":"packages/daemon/src"}' },
      { tool: "read", action: "result", input: '{"path":"packages/client/src/client.ts","offset":600,"limit":200}' },
      { tool: "bash", action: "call", input: '{"command":"git diff --stat main"}' },
      { tool: "edit", action: "call", input: '{"path":"packages/daemon/src/session/resume.ts","old":"const snap = await read(file)"}' },
      { tool: "bash", action: "result", input: '{"command":"bun test src/session 2>&1"}' },
      { tool: "read", action: "call", input: '{"path":"docs/prd/compaction.md"}' },
      { tool: "ls", action: "call", input: '{"path":"packages/daemon/src/compaction"}' },
      { tool: "bash", action: "call", input: '{"command":"pnpm -r typecheck"}' },
      { tool: "read", action: "call", input: '{"path":"packages/daemon/src/protocol.ts","offset":870}' },
      { tool: "grep", action: "result", input: '{"pattern":"compactionEnd"}' },
    ],
  },
  at: NOW - 300_000,
};

const FALLBACK: CompactionInfo = {
  ...AUTO,
  id: "c4",
  trigger: "manual",
  tokensBefore: 19480,
  tokensAfter: 5210,
  kept: 4,
  summarized: 26,
  fallback: { from: "jev", error: { code: "openrouter_error", params: { status: 402 } } },
  at: NOW - 30_000,
};

export const compactionJevScreen: StandScreen = {
  id: "compaction-jev",
  title: "Сжатие контекста: Jev и откат на пересказ (НЕТ В МАКЕТЕ)",
  task: "COMPACT-060",
  render: () => (
    <Chat
      items={[
        { kind: "user", key: "u0", text: "Добавь resume сессий в демон" },
        { kind: "custom", key: "c3", node: <CompactionStrip info={JEV} defaultExpanded /> },
        { kind: "text", key: "a0", text: "Продолжаю: подключаю снапшоты к клиенту.", live: false },
        { kind: "custom", key: "c4", node: <CompactionStrip info={FALLBACK} defaultExpanded /> },
        { kind: "compaction", key: "c5", info: { ...FALLBACK, id: "c5", fallback: { from: "jev", error: { code: "openrouter_no_key" } } } },
      ]}
    />
  ),
};

const noop = () => {};

export function compactionSettingsProps(over: Partial<CompactionViewProps> = {}): CompactionViewProps {
  return {
    settings: { threshold: 80, method: "jev" },
    hasKey: true,
    onMethod: noop,
    onThreshold: noop,
    onSaveKey: noop,
    onTestKey: noop,
    onDeleteKey: noop,
    ...over,
  };
}

export const compactionSettingsScreens: StandScreen[] = [
  {
    id: "settings-compaction",
    title: "Настройки: сжатие контекста, Jev и ключ задан (нет в макете, COMPACT-060)",
    task: "COMPACT-060",
    render: () => (
      <SettingsWindow section="compaction">
        <CompactionView {...compactionSettingsProps({ keyTest: { ok: true } })} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-compaction-nokey",
    title: "Настройки: сжатие контекста, Jev без ключа, ошибка проверки (COMPACT-060)",
    task: "COMPACT-060",
    render: () => (
      <SettingsWindow section="compaction">
        <CompactionView {...compactionSettingsProps({ hasKey: false, keyTest: { ok: false, error: { code: "openrouter_unreachable" } } })} />
      </SettingsWindow>
    ),
  },
  {
    id: "settings-compaction-summary",
    title: "Настройки: сжатие контекста, пересказ, неверный порог (COMPACT-060)",
    task: "COMPACT-060",
    render: () => (
      <SettingsWindow section="compaction">
        <CompactionView
          {...compactionSettingsProps({ settings: { threshold: 70, method: "summary" }, hasKey: false, settingsError: { code: "compaction_settings_invalid", params: { field: "threshold" } } })}
        />
      </SettingsWindow>
    ),
  },
];

export const compactionScreens: StandScreen[] = [compactionScreen, compactionJevScreen, ...compactionSettingsScreens];

// Transcript screens (GUI-013): the transcript of screens 1 and 14 and element 06 of board 6, with
// fixtures that repeat the design's text. Fixtures are client messages, turned into items by the same
// code as in the app; what later tasks draw in the column (chips table, permission request, terminal
// insert) is a box of the design's size, left out of the check. The sidebar, the header and the
// composer belong to GUI-012 and GUI-014: their areas are stand-ins and are not compared.
import type { ReactNode } from "react";
import type { ChatMessage, PermissionRequest, ToolCallState, TranscriptState } from "@code-gremlin/client";
import { toolCallKey } from "@code-gremlin/client";
import { ChatCard } from "@/features/chat/ChatCard";
import { RightPanel } from "@/features/right-panel/RightPanel";
import { Thinking, TranscriptColumn, TranscriptView, TurnErrorBlock, transcriptItems, type TranscriptItem } from "@/features/transcript";
import { AppShell } from "@/shell/AppShell";
import { Button } from "@/ui";
import { previewRect } from "../Patch";
import type { StandScreen } from "../types";
import { screen1ChipsItem } from "./chipsTable";

const T0 = 0;

export function state(messages: ChatMessage[], toolCalls: ToolCallState[], streaming: TranscriptState["streaming"] = null) {
  return { messages, streaming, toolCalls: Object.fromEntries(toolCalls.map((c) => [c.key, c])) };
}

/** A box of a later task's block, as tall as in design.pen. */
export function stub(key: string, height: number): TranscriptItem {
  return { kind: "custom", key, node: <div style={{ height }} /> };
}

/** Puts `extra` after the item with key `after`, and sets a tool row's result text. */
export function patch(items: TranscriptItem[], edits: { after?: Record<string, TranscriptItem>; summary?: Record<string, string> }) {
  return items.flatMap((item) => {
    const it = item.kind === "tool" && edits.summary?.[item.key] ? { ...item, summary: edits.summary[item.key] } : item;
    const extra = edits.after?.[item.key];
    return extra ? [it, extra] : [it];
  });
}

/** Chat window of a screen: sidebar and right panel as on the screen, the composer a box of its height. */
function ChatScreen({ items, composerHeight, rightPanel }: { items: TranscriptItem[]; composerHeight: number; rightPanel: boolean }) {
  return (
    <AppShell
      sidebar={<div />}
      chat={<ChatCard header={null} transcript={<TranscriptView items={items} />} composer={<div style={{ height: composerHeight }} />} />}
      rightPanel={rightPanel ? <RightPanel /> : undefined}
    />
  );
}

// Screen 1: chat card x 280, transcript under the 52 header, 689 tall, composer 143.

const RESUME_CODE = `export async function resumeSession(id: string) {
  const snap = await store.latestSnapshot(id);
  return runtime.attach(snap, { replay: "tail" });
}`;

const screen1Calls: ToolCallState[] = [
  {
    key: toolCallKey(1, "c1"),
    id: "c1",
    messageIndex: 1,
    name: "bash",
    args: { command: "pnpm test --filter daemon" },
    status: "done",
    result: "Test Files  4 passed (4)\n     Tests  23 passed (23)",
  },
];

export const screen1 = state(
  [
    { role: "user", text: "Добавь resume сессий в демон. Тесты worktree и парсер llama.app вынеси в чипы", timestamp: T0 },
    {
      role: "assistant",
      text: [
        "Сессии уже лежат в SQLite, так что resume - это чтение снапшота и повторная подписка клиента. План:",
        "",
        "1. `resumeSession` в `session/resume.ts` читает последний снапшот",
        "2. Обработчик `session.resume` отдаёт хвост событий после `lastSeq`",
        "3. Тесты worktree и парсер llama.app идут в чипы параллельно",
        "",
        "```ts session/resume.ts",
        RESUME_CODE,
        "```",
      ].join("\n"),
      thinking: "",
      toolCalls: [{ id: "c1", name: "bash", args: { command: "pnpm test --filter daemon" } }],
      timestamp: T0,
    },
    { role: "toolResult", toolCallId: "c1", toolName: "bash", text: "Test Files  4 passed (4)", isError: false, timestamp: T0 },
  ],
  screen1Calls,
  { text: "Пока чипы работают, добавляю зависимость для снапшотов", thinking: "" },
);

/** The request of screen 1 (the amber row under the streamed text). */
export const SCREEN1_REQUEST: PermissionRequest = {
  id: "r1",
  toolCallId: "c2",
  tool: "bash",
  args: { command: "pnpm add better-sqlite3@11.3.0 --filter daemon" },
  dangerous: false,
  reasons: [{ code: "unknown_command", params: { command: "pnpm add better-sqlite3@11.3.0 --filter daemon" } }],
  alwaysRules: [{ kind: "command", prefix: "pnpm add" }],
  project: "~/dev/Code-Gremlin",
  at: 0,
};

export const screen1Items = patch(transcriptItems(screen1), {
  summary: { [toolCallKey(1, "c1")]: "23 passed · 4.1 s" },
  // «Запустил 2 чипа» and its table (CHIP-026), then the permission request under the streamed text (CONN-038).
  after: { [toolCallKey(1, "c1")]: screen1ChipsItem, "m3-text": { kind: "permission", key: "permission", request: SCREEN1_REQUEST } },
});

/** Column of screen 1 at x 52, y 61 of the transcript (window 332, 121). */
const S1 = { x: 332, y: 121 };

export const transcriptScreen1: StandScreen = {
  id: "transcript-1",
  title: "Транскрипт (экран 1)",
  task: "GUI-013",
  preview: "1-expanded",
  only: [[281, 61, 823, 688]],
  ignore: [
    // Chat navigation beads on the left (M3).
    previewRect([294, 390, 16, 126], 2),
  ],
  render: () => <ChatScreen items={screen1Items} composerHeight={143} rightPanel />,
};

// Screen 14: no right panel, chat 1152 wide, transcript 731 tall, composer 101.

const PATCH_OUTPUT = [
  "error: patch failed: .zshrc:42",
  "error: .zshrc: patch does not apply",
  "hint: строки 40-48 изменены после создания патча",
  "",
  "Command exited with code 1",
].join("\n");

const screen14 = state(
  [
    { role: "user", text: "Перенеси алиасы из .bash_profile в .zshrc и убери дубли", timestamp: T0 },
    {
      role: "assistant",
      text: "Нашёл 14 алиасов, 3 из них уже есть в .zshrc. Собрал патч и применяю его:",
      thinking: "",
      toolCalls: [{ id: "c1", name: "bash", args: { command: "git apply ../zshrc.patch" } }],
      timestamp: T0,
    },
    { role: "toolResult", toolCallId: "c1", toolName: "bash", text: PATCH_OUTPUT, isError: true, timestamp: T0 },
    {
      role: "assistant",
      text: "Ваши правки в строках 40-48 появились после того, как я собрал патч. Посмотрите их:",
      thinking: "",
      toolCalls: [],
      timestamp: T0,
    },
  ],
  [{ key: toolCallKey(1, "c1"), id: "c1", messageIndex: 1, name: "bash", args: { command: "git apply ../zshrc.patch" }, status: "error", result: PATCH_OUTPUT }],
);

/**
 * The turn error of screen 14 with its design text and buttons. In the design the block stands for a
 * failed tool call; the daemon reports turn errors of the model only (codes, i18n texts).
 */
const screen14Error: ReactNode = (
  <TurnErrorBlock
    meta="bash · код 1"
    actions={
      <>
        <Button variant="inverse" size="sm">
          Показать конфликт
        </Button>
        <Button variant="secondary" size="sm">
          Повторить ход
        </Button>
      </>
    }
  >
    Агент остановился, чтобы не перезаписать .zshrc поверх ваших правок в строках 40-48. Можно повторить ход, открыть конфликт или ответить агенту, как поступить
  </TurnErrorBlock>
);

const screen14Items = patch(transcriptItems(screen14), {
  summary: { [toolCallKey(1, "c1")]: "код 1 · 0.2 s" },
  after: {
    [toolCallKey(1, "c1")]: { kind: "custom", key: "turn-error", node: screen14Error },
    // Terminal insert under the last paragraph (M3/M4).
    "m3-text": stub("terminal", 186),
  },
});

/** Column of screen 14 at x 216, y 117 of the transcript (window 496, 177). */
const S14 = { x: 496, y: 177 };

export const transcriptScreen14: StandScreen = {
  id: "transcript-14",
  title: "Транскрипт: ошибка хода (экран 14)",
  task: "GUI-013",
  preview: "14-session-error",
  only: [[281, 61, 1151, 730]],
  ignore: [previewRect([S14.x, S14.y + 408, 720, 186]), previewRect([294, 390, 16, 14], 2)],
  render: () => <ChatScreen items={screen14Items} composerHeight={101} rightPanel={false} />,
};

// Board 6 (1440 x 2914), element 06 «Размышления» at x 348, y 1120 of the board: compared through
// the window at board y 1000.

const BOARD_Y = 1000;
const E06 = { x: 348, y: 1120 - BOARD_Y };

const thinkingItems: TranscriptItem[] = [
  { kind: "custom", key: "collapsed", node: <Thinking text="" label="Размышлял 14 с" meta="1.2k токенов" /> },
  {
    kind: "custom",
    key: "expanded",
    node: (
      <Thinking
        text="Снапшот может отставать от журнала на несколько событий. Значит, после attach нужно доиграть события с seq больше snap.seq, иначе клиент пропустит хвост. Проверю, есть ли индекс по (session_id, seq)"
        label="Размышлял 9 с"
        defaultExpanded
      />
    ),
  },
  { kind: "text", key: "answer", text: "Добавлю доигрывание хвоста: снапшот может отставать от журнала", live: false },
];

export const transcriptThinking: StandScreen = {
  id: "transcript-6-thinking",
  title: "Размышления (доска 6, элемент 06)",
  task: "GUI-013",
  preview: "6-chat-elements",
  previewOrigin: [0, BOARD_Y],
  only: [previewRect([E06.x, E06.y, 720, 137], 2)],
  render: () => (
    <div style={{ position: "absolute", inset: 0, background: "var(--card)" }}>
      <div style={{ position: "absolute", left: E06.x, top: E06.y, width: 720 }}>
        <TranscriptColumn items={thinkingItems} />
      </div>
    </div>
  ),
};

// Board 6, section 09 «Опасная команда» (CONN-038): the normal request at board y 1915 and the
// dangerous one at 1996, x 348; compared through the window at board y 1500. The board's captions
// («Обычный запрос», «Опасная команда» above the cards) are not ours: only the cards are compared.

const PERM_BOARD_Y = 1500;
const PERM = { x: 348, normal: 1915 - PERM_BOARD_Y, danger: 1996 - PERM_BOARD_Y };

const BOARD_NORMAL: PermissionRequest = { ...SCREEN1_REQUEST, args: { command: "pnpm add better-sqlite3@11.3.0" } };
const BOARD_DANGER: PermissionRequest = {
  id: "r2",
  toolCallId: "c3",
  tool: "bash",
  args: { command: "rm -rf ~/dev/Coding-Agent/build ~/dev/Coding-Agent/.cache" },
  dangerous: true,
  reasons: [
    { code: "denylist", params: { pattern: "rm -rf", command: "rm -rf ~/dev/Coding-Agent/build ~/dev/Coding-Agent/.cache" } },
    { code: "outside_worktree", params: { path: "~/dev/Coding-Agent/build" } },
  ],
  project: "~/dev/Code-Gremlin",
  at: 0,
};

export const transcriptPermission: StandScreen = {
  id: "transcript-6-permission",
  title: "Запрос разрешения: обычный и опасный (доска 6, раздел 09)",
  task: "CONN-038",
  preview: "6-chat-elements",
  previewOrigin: [0, PERM_BOARD_Y],
  only: [previewRect([PERM.x, PERM.normal, 720, 38], 1), previewRect([PERM.x, PERM.danger, 720, 156], 1)],
  // The explanation under the command: the design's sentence is the designer's; ours comes from the reasons.
  ignore: [previewRect([PERM.x + 14, PERM.danger + 86, 692, 20])],
  render: () => (
    <div style={{ position: "absolute", inset: 0, background: "var(--card)" }}>
      <div style={{ position: "absolute", left: PERM.x, top: PERM.normal, width: 720 }}>
        <TranscriptColumn items={[{ kind: "permission", key: "normal", request: BOARD_NORMAL }]} />
      </div>
      <div style={{ position: "absolute", left: PERM.x, top: PERM.danger, width: 720 }}>
        <TranscriptColumn items={[{ kind: "permission", key: "danger", request: BOARD_DANGER }]} />
      </div>
    </div>
  ),
};

export const transcriptScreens: StandScreen[] = [transcriptScreen1, transcriptScreen14, transcriptThinking, transcriptPermission];


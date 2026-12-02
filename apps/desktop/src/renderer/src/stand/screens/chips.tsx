// CHIP-026 stand screens: the open chip (17), the stopped chip (18), the chip delete dialog (19), the
// session delete dialog with its options (12) and the chips table of screen 1. Fixtures are client
// messages and sessions with the design's text, turned into items by the app's code. Screens 17 and
// 18 carry the chip tree and the chip header of CHIP-025 (its sidebar and header row are compared
// too). Left out of the check: the composer, the chat navigation beads, the tabs «Изменения» /
// «Терминал» and the chip's changes (later tasks).
import { useState, type ReactNode } from "react";
import { Archive, Split } from "lucide-react";
import { toolCallKey, type ChatMessage, type SessionMeta, type ToolCallState } from "@code-gremlin/client";
import { ChatCard } from "@/features/chat/ChatCard";
import { ChatHeader } from "@/features/chat-header/ChatHeader";
import { ChipTabView, type ChipTabViewProps } from "@/features/chips/ChipTab";
import { ChipDataContext, type ChipData } from "@/features/chips/context";
import { ComposerFrame } from "@/features/composer/ComposerFrame";
import { AttachButton, ModeLabel, ModelButton, SendButton, type SendState } from "@/features/composer/controls";
import { ComposerBar, ComposerColumn, ComposerWrap } from "@/features/composer/layout";
import { ComposerLift } from "./composer";
import { PanelBody, PanelTab, PanelTabRow, RightPanel } from "@/features/right-panel/RightPanel";
import { DeleteSessionDialog } from "@/features/sidebar/DeleteSessionDialog";
import { SessionTree } from "@/features/sidebar/SessionTree";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { groupProjects } from "@/features/sidebar/tree";
import { WindowLayer } from "@/features/sidebar/WindowLayer";
import { transcriptItems, TranscriptView, type TranscriptItem } from "@/features/transcript";
import { withParentNote } from "@/features/transcript/model";
import { AppShell } from "@/shell/AppShell";
import { Icon } from "@/ui";
import { previewRect } from "../Patch";
import type { Rect, StandScreen } from "../types";
import { AGENT, chip, chipsOf, HOME, rowContent, session, sessionsWith, TITLE, Tree } from "./sidebar";
import { patch, state } from "./transcript";
import s from "./chips.module.css";

const noop = () => {};

/** 2026-11-23 14:12 local: «start_task · 14:12»; the chip stopped at 14:41. */
const T_BRIEF = new Date(2026, 10, 23, 14, 12).getTime();
const T_STOP = new Date(2026, 10, 23, 14, 41).getTime();

// ---- Screens 17-19: the chip «Тесты worktree-менеджера» of «Демон: протокол сессий». ----

const PARENT: SessionMeta = { ...session("daemon", TITLE, "waiting", "Ждёт разрешения: pnpm add"), isolation: "worktree", branch: "agent/daemon-protocol" };
const CHIP = (status: SessionMeta["status"]): SessionMeta => ({
  ...session("chip", "Тесты worktree-менеджера", status, ""),
  parentId: PARENT.id,
  isolation: "worktree",
  branch: "agent/worktree-tests",
  worktree: `${AGENT}-worktrees/coding-agent/s_7f3a-c1`,
  model: { connectionId: "llama", modelId: "qwen3.8-30b-a3b" },
});

const BRIEF = "Покрой тестами packages/daemon/src/worktree: создание, удаление, параллельное удаление двух worktree, очистка веток agent/*. Используй vitest, как в остальном демоне. Публичный API менеджера не меняй";

function chipState(stopped: boolean) {
  const calls: ToolCallState[] = [
    { key: toolCallKey(1, "r"), id: "r", messageIndex: 1, name: "read", args: { path: "src/worktree/manager.ts" }, status: "done", result: "…" },
    { key: toolCallKey(1, "w"), id: "w", messageIndex: 1, name: "write", args: { path: "src/worktree/manager.test.ts", content: "…" }, status: "done", result: "ok" },
    { key: toolCallKey(1, "b"), id: "b", messageIndex: 1, name: "bash", args: { command: "pnpm vitest run worktree" }, status: "error" },
    { key: toolCallKey(5, "e"), id: "e", messageIndex: 5, name: "edit", args: { path: "src/worktree/manager.ts", old: "a", new: "b" }, status: "done", result: "ok" },
    // The failed bash has no output in the fixture: the design draws it closed (the app opens a failed
    // call with output). Running in 17; in 18 the stop cut it off (no result).
    { key: toolCallKey(5, "b2"), id: "b2", messageIndex: 5, name: "bash", args: { command: "pnpm vitest run worktree" }, status: stopped ? "error" : "running" },
  ];
  const messages: ChatMessage[] = [
    { role: "user", text: BRIEF, timestamp: T_BRIEF, origin: { kind: "parent", parentId: PARENT.id } },
    {
      role: "assistant",
      text: "Начну с текущего API менеджера и существующих тестов",
      thinking: "",
      toolCalls: calls.slice(0, 3).map((c) => ({ id: c.id, name: c.name, args: c.args })),
      timestamp: T_BRIEF,
    },
    { role: "toolResult", toolCallId: "r", toolName: "read", text: "…", isError: false, timestamp: T_BRIEF },
    { role: "toolResult", toolCallId: "w", toolName: "write", text: "ok", isError: false, timestamp: T_BRIEF },
    { role: "toolResult", toolCallId: "b", toolName: "bash", text: "17 failed", isError: true, timestamp: T_BRIEF },
    {
      role: "assistant",
      text: "Падает параллельное удаление: два вызова git worktree remove берут один lock-файл .git/worktrees. Добавляю очередь удалений в менеджер, публичный API при этом не меняется",
      thinking: "",
      toolCalls: calls.slice(3).map((c) => ({ id: c.id, name: c.name, args: c.args })),
      timestamp: T_STOP,
      ...(stopped ? { error: { code: "aborted" as const }, stop: { reason: "user" as const, at: T_STOP } } : {}),
    },
  ];
  return state(messages, calls);
}

function chipItems(stopped: boolean): TranscriptItem[] {
  const items = transcriptItems(chipState(stopped), { chip: true });
  return withParentNote(
    patch(items, {
      summary: {
        [toolCallKey(1, "r")]: "186 строк",
        [toolCallKey(1, "w")]: "+214",
        [toolCallKey(1, "b")]: "41 passed · 17 failed",
        [toolCallKey(5, "e")]: "+18 −4",
        [toolCallKey(5, "b2")]: stopped ? "прерван на 9 s" : "идёт · 12 s",
      },
    }),
    CHIP(stopped ? "stopped" : "running"),
  );
}

function chipData(status: SessionMeta["status"]): ChipData {
  return { sessions: [PARENT, CHIP(status)], sessionId: "chip", now: T_STOP };
}

function Composer({ placeholder, send }: { placeholder: string; send: SendState }) {
  const [text, setText] = useState("");
  return (
    <ComposerLift>
      <ComposerWrap>
        <ComposerColumn>
          <ComposerFrame
            value={text}
            onChange={setText}
            placeholder={placeholder}
            leading={<AttachButton />}
            send={<SendButton state={send} onStop={noop} />}
          />
          <ComposerBar left={<ModeLabel mode="auto" />} right={<ModelButton model="qwen3.8-30b-a3b" connection="llama.app" online />} />
        </ComposerColumn>
      </ComposerWrap>
    </ComposerLift>
  );
}

const TAB_17: ChipTabViewProps = {
  parent: TITLE,
  status: "running",
  statusText: "работает · 2:14",
  model: "qwen3.8-30b-a3b",
  branch: "agent/worktree-tests",
  worktree: "…/coding-agent/s_7f3a-c1",
  mode: "Авто, как у родителя",
  canMerge: false,
  hint: { text: "Станет доступно, когда чип закончит ход" },
  toggle: { kind: "stop" },
};

const TAB_18: ChipTabViewProps = {
  ...TAB_17,
  status: "stopped",
  statusText: "остановлен · 14:41",
  canMerge: true,
  hint: { text: "Можно слить то, что чип успел сделать. 17 тестов падают" },
  toggle: { kind: "resume" },
};

function ChipPanel({ tab }: { tab: ChipTabViewProps }) {
  return (
    // No heading (BRW-160, not in design.pen), so the tab's content still compares with the design.
    <RightPanel>
      <PanelBody>
        <ChipTabView {...tab} />
      </PanelBody>
    </RightPanel>
  );
}

/** The sidebar of screens 17-19 (CHIP-025): the chip tree with the open chip. */
function ChipTree({ stopped }: { stopped: boolean }) {
  const tests = stopped
    ? chip("tests", "Тесты worktree-менеджера", "stopped", "Остановлен вами · 41 из 58")
    : chip("tests", "Тесты worktree-менеджера", "running", "pnpm test: 41 из 58");
  const projects = groupProjects(sessionsWith(session("daemon", TITLE, "waiting", "Ждёт разрешения: pnpm add"), chipsOf(tests)), HOME);
  return <SessionTree projects={projects} activeId={tests.id} onMenu={noop} />;
}

function ChipWindow({ stopped, children }: { stopped: boolean; children?: ReactNode }) {
  return (
    <ChipDataContext.Provider value={chipData(stopped ? "stopped" : "running")}>
      <WindowLayer>
        <AppShell
          sidebar={<Sidebar tree={<ChipTree stopped={stopped} />} />}
          chat={
            <ChatCard
              header={
                <ChatHeader
                  title="Тесты worktree-менеджера"
                  branch="agent/worktree-tests"
                  parent={{ title: TITLE, onOpen: noop }}
                  chipAction={{ kind: stopped ? "resume" : "stop", onClick: noop }}
                  onMenu={noop}
                  panelTabs={
                    <PanelTabRow>
                      <PanelTab icon={Split} label="Чип" active />
                    </PanelTabRow>
                  }
                />
              }
              transcript={<TranscriptView items={chipItems(stopped)} chip />}
              composer={
                <Composer
                  placeholder={stopped ? "Написать чипу, чтобы продолжить с этого места" : "Написать чипу напрямую. Родитель узнает об этом после хода"}
                  send={stopped ? "empty" : "running"}
                />
              }
            />
          }
          rightPanel={<ChipPanel tab={stopped ? TAB_18 : TAB_17} />}
        />
        {children}
      </WindowLayer>
    </ChipDataContext.Provider>
  );
}

/** Areas of screens 17-19 that are this task's: the transcript and the «Чип» tab without the changes. */
const CHIP_ONLY: Rect[] = [previewRect([280, 60, 824, 731]), previewRect([1112, 8, 320, 884])];
const CHIP_IGNORE: Rect[] = [
  // Chat navigation beads (M3 chat navigation).
  previewRect([294, 390, 16, 42], 2),
  // The tabs (text on design.pen, a row of icons since BRW-160), and the chip's changes.
  previewRect([1128, 20, 292, 28]),
  previewRect([1128, 297, 288, 66], 2),
];

/** CHIP-025's areas of screens 17 and 18: the sidebar column and the chat header row; «Архив» in
 * the sidebar footer is hidden while there is no archive. */
const TREE_HEADER_ONLY: Rect[] = [
  [0, 0, 281, 901],
  [281, 9, 822, 52],
];
const FOOTER: Rect = [12, 812, 257, 46];

export const chipOpenScreen: StandScreen = {
  id: "chip-17",
  title: "Чип открыт (экран 17)",
  task: "CHIP-025, CHIP-026",
  preview: "17-chip-open",
  only: [...TREE_HEADER_ONLY, ...CHIP_ONLY],
  ignore: [FOOTER, ...CHIP_IGNORE, ...rowContent()],
  render: () => <ChipWindow stopped={false} />,
};

export const chipStoppedScreen: StandScreen = {
  id: "chip-18",
  title: "Чип остановлен (экран 18)",
  task: "CHIP-025, CHIP-026",
  preview: "18-chip-stopped",
  only: [...TREE_HEADER_ONLY, ...CHIP_ONLY],
  ignore: [FOOTER, ...CHIP_IGNORE, ...rowContent()],
  render: () => <ChipWindow stopped />,
};

export const chipDeleteScreen: StandScreen = {
  id: "chip-19",
  title: "Удаление чипа (экран 19)",
  task: "CHIP-026",
  preview: "19-chip-delete",
  only: CHIP_ONLY,
  ignore: CHIP_IGNORE,
  render: () => (
    <ChipWindow stopped>
      <DeleteSessionDialog
        chip
        title="Тесты worktree-менеджера"
        body="Транскрипт чипа удалится. Его итог останется в истории «Демон: протокол сессий»"
        worktree={{ label: "Удалить worktree", sub: "~/dev/.coding-agent-worktrees/coding-agent/s_7f3a-c1", checked: true }}
        branch={{ label: "Удалить ветку agent/worktree-tests", sub: "2 коммита, +232 −4", warn: "Ветка не слита в agent/daemon-protocol", checked: false }}
        onConfirm={noop}
        onCancel={noop}
      />
    </ChipWindow>
  ),
};

// ---- Screen 12: the session delete dialog with its options. ----

/** «В архив» (stand only: the app has no archive yet). */
function ArchiveLink() {
  return (
    <span className={s.archive}>
      <Icon icon={Archive} size={14} />
      В архив
    </span>
  );
}

export const sessionDeleteScreen: StandScreen = {
  id: "delete-12",
  title: "Удаление сессии с чипами (экран 12)",
  task: "CHIP-026",
  preview: "12-delete",
  // The dialog; what is under the scrim belongs to other screens.
  only: [previewRect([480, 250, 480, 296], 2)],
  render: () => (
    <WindowLayer>
      <AppShell sidebar={<Sidebar tree={<Tree />} />} chat={<ChatCard header={<ChatHeader title={TITLE} onMenu={noop} />} />} rightPanel={<RightPanel />} />
      <DeleteSessionDialog
        title={TITLE}
        body="Транскрипт и 4 чипа удалятся без возможности вернуть. Если сессия ещё может пригодиться, отправьте её в архив"
        worktree={{ label: "Удалить worktree сессии и чипов", sub: "5 папок в ~/dev/.coding-agent-worktrees/coding-agent", checked: true }}
        branch={{
          label: "Удалить ветки",
          sub: "agent/daemon-protocol и 4 ветки чипов",
          warn: "2 ветки не слиты: agent/daemon-protocol, agent/llama-parser",
          checked: false,
        }}
        secondaryAction={<ArchiveLink />}
        onConfirm={noop}
        onCancel={noop}
      />
    </WindowLayer>
  ),
};

export const chipScreens: StandScreen[] = [chipOpenScreen, chipStoppedScreen, chipDeleteScreen, sessionDeleteScreen];

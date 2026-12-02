// GUI-015 stand screens: the right panel of screen 1, the model server block (screen 15) and the
// lost daemon (screen 16). Fixtures repeat the design's text. The stand shows the full design where
// the app hides what M2 has no data for (branch and worktree rows, «Архив», «Подключения» are left out
// of the comparison or drawn as stand-only stand-ins, like GUI-014's composer screens).
import { useState, type ReactNode } from "react";
import { Archive, Cpu, Folder, FolderGit2, GitBranch, Laptop, List } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toolCallKey, type ChatMessage } from "@code-gremlin/client";
import { ChatCard } from "@/features/chat/ChatCard";
import { ChatHeader } from "@/features/chat-header/ChatHeader";
import { ComposerFrame } from "@/features/composer/ComposerFrame";
import { AttachButton, ModeLabel, ModelButton, SendButton, type SendState } from "@/features/composer/controls";
import { ComposerBar, ComposerColumn, ComposerWrap } from "@/features/composer/layout";
import { ComposerLift } from "./composer";
import { DaemonBanner } from "@/features/connection/DaemonBanner";
import { EnvRow, PanelBlock, PanelBody, PanelTab, PanelTabRow, RightPanel } from "@/features/right-panel/RightPanel";
import { SessionTree } from "@/features/sidebar/SessionTree";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { groupProjects } from "@/features/sidebar/tree";
import { WindowLayer } from "@/features/sidebar/WindowLayer";
import { TurnErrorBlock, transcriptItems, TranscriptView, type TranscriptItem } from "@/features/transcript";
import { TurnErrorContext } from "@/features/transcript/TurnError";
import { AppShell } from "@/shell/AppShell";
import { Button, Icon } from "@/ui";
import { previewRect } from "../Patch";
import type { Rect, StandScreen } from "../types";
import { ACTIVE, chip, chipsOf, DAEMON_BRANCH, HOME, rowContent, session, sessionsWith, Tree, TITLE } from "./sidebar";
import { screen1ChipsItem, screen15ChipsItem } from "./chipsTable";
import { patch, screen1, screen1Items, state } from "./transcript";
import ss from "./gui015.module.css";

const noop = () => {};

/** «Среда» of screens 1 and 16 with the design's rows (branch and worktree: stand only in M2). */
function EnvPanel({ offline }: { offline?: boolean }) {
  const { t } = useTranslation();
  return (
    <RightPanel offline={offline}>
      <PanelBody>
        <PanelBlock title={t("rightPanel.blocks.env")}>
          <EnvRow icon={Laptop} label={t("rightPanel.env.computer")} />
          <EnvRow icon={Folder} label="coding-agent" meta="~/dev" />
          <EnvRow icon={GitBranch} label="agent/daemon-protocol" mono />
          <EnvRow icon={FolderGit2} label={t("rightPanel.env.worktree")} meta="s_7f3a" />
          <EnvRow icon={Cpu} label="qwen3.8-27b" mono meta="llama.app" />
        </PanelBlock>
      </PanelBody>
    </RightPanel>
  );
}

/** «Архив» of the footer (hidden in the app while there is no archive): stand only, design.pen's row. */
function ArchiveRow() {
  return (
    <div className={ss.footerItem}>
      <Icon icon={Archive} size={16} />
      <span className={ss.footerLabel}>Архив</span>
    </div>
  );
}

function Composer({ placeholder, online, send, dimmed }: { placeholder: string; online: boolean; send: SendState; dimmed?: boolean }) {
  const [text, setText] = useState("");
  return (
    <ComposerLift>
      <ComposerWrap>
        <ComposerColumn>
          <ComposerFrame
            value={text}
            onChange={setText}
            placeholder={placeholder}
            dimmed={dimmed}
            leading={<AttachButton />}
            send={<SendButton state={send} onStop={noop} />}
          />
          <ComposerBar dimmed={dimmed} left={<ModeLabel mode="auto" />} right={<ModelButton model="qwen3.8-27b" connection="llama.app" online={online} />} />
        </ComposerColumn>
      </ComposerWrap>
    </ComposerLift>
  );
}

/**
 * The composer of screens 16 (chat 824 wide, column at 332) and 15 (chat 1152, column at 496): the
 * design's box 791-876 and the app's box and row 792-876 (GUI-031), with their strokes. The app's box
 * is 20 wider on each side than the design's (POLISH-082, user's decision 2026-11-26): 312 and 476.
 */
const COMPOSER_16 = previewRect([312, 791, 760, 85], 2);
const COMPOSER_15 = previewRect([476, 791, 760, 85], 2);

/**
 * The panel's tab icons at the end of the chat header (POLISH-168): «Среда», lit while the panel is open. «Изменения» and
 * «Терминал» (M3/M4) are not drawn.
 */
function EnvTabIcon({ open }: { open?: boolean }) {
  const { t } = useTranslation();
  return (
    <PanelTabRow>
      <PanelTab icon={List} label={t("rightPanel.tabs.env")} active={open} focusable />
    </PanelTabRow>
  );
}

function header(title: string): ReactNode {
  return <ChatHeader title={title} branch={DAEMON_BRANCH} onMenu={noop} panelTabs={<EnvTabIcon open />} />;
}

// ---- Screen 1: the right panel and the header's panel button. ----

export const rightPanelScreen1: StandScreen = {
  id: "right-panel-1",
  title: "Правая панель: Среда (экран 1)",
  task: "GUI-015",
  preview: "1-expanded",
  // The header row and the «Среда» block; the tabs «Изменения», «Терминал» (M3/M4) and the blocks
  // Главы, Контекст, Инструменты, Изменения under it are not in M2.
  only: [previewRect([1112, 8, 320, 52]), previewRect([1128, 76, 288, 177], 2), previewRect([1064, 20, 28, 28], 2)],
  // The tabs: text on design.pen, a row of icons since BRW-160 (the user's decision).
  ignore: [previewRect([1128, 20, 292, 28])],
  render: () => (
    <WindowLayer>
      <AppShell sidebar={<Sidebar tree={<Tree />} />} chat={<ChatCard header={header(TITLE)} />} rightPanel={<EnvPanel />} />
    </WindowLayer>
  ),
};

// ---- Screen 16: no connection to the daemon. ----

/** Areas of later tasks on screens 15 and 16: the worktree note of the header. */
const headerM3 = (chatWidth: number): Rect[] => [previewRect([280 + chatWidth - 245, 26, 195, 16], 2)];

function Screen16() {
  return (
    <WindowLayer>
      <AppShell
        sidebar={<Sidebar offline tree={<Tree />} footerExtra={<ArchiveRow />} />}
        chat={
          <ChatCard
            header={header(TITLE)}
            banner={<DaemonBanner meta="ws://127.0.0.1:47011 · повтор через 3 с" onRetry={noop} onRestart={noop} />}
            offline
            transcript={<TranscriptView items={screen1Items} />}
            composer={<Composer placeholder="Отправка недоступна, пока нет связи с демоном" online send="running" dimmed />}
          />
        }
        rightPanel={<EnvPanel offline />}
      />
    </WindowLayer>
  );
}

/** Column of screen 16 at window 332, 163 (screen 1's, 42 lower under the 48 strip). */
const S16 = { x: 332, y: 163 };

export const daemonDownScreen: StandScreen = {
  id: "daemon-16",
  title: "Нет связи с демоном (экран 16)",
  task: "GUI-015",
  preview: "16-daemon-down",
  only: [
    // Sidebar, the chat card, the right panel header and «Среда».
    [0, 0, 281, 901],
    previewRect([280, 8, 824, 884]),
    previewRect([1112, 8, 320, 52]),
    previewRect([1128, 76, 288, 177], 2),
  ],
  ignore: [
    ...headerM3(824),
    previewRect([1193, 20, 176, 28]),
    // Chat navigation beads (M3).
    previewRect([294, 438, 16, 126], 2),
    // The composer: mode and model under the box (GUI-031, Decisions 2026-11-24).
    COMPOSER_16,
    // Sidebar rows: the status sign on the right (GUI-033, Decisions 2026-11-24).
    ...rowContent(),
  ],
  render: () => <Screen16 />,
};

// ---- Screen 15: the model server does not answer. ----

/** The client writes «Ждёт llama.app» from it (CHIP-025). */
const OFFLINE = { code: "connection_offline" as const, params: { connectionId: "local", connection: "llama.app", url: "http://127.0.0.1:9931/v1" } };

/** «Демон» failed; its two running chips wait for the server in the queue (CHIP-024's «Ждёт …»). */
const SESSIONS_15 = sessionsWith(
  session("daemon", "Демон: протокол сессий", "error", "llama.app не отвечает"),
  chipsOf(chip("tests", "Тесты worktree-менеджера", "queued", "")).map((c) =>
    c.id === "tests" || c.id === "parser" ? { ...c, status: "queued" as const, recap: "", queueReason: OFFLINE } : c,
  ),
);

/** Screen 1's turn without the streamed text, failed with `llm_unreachable`. */
const screen15Messages: ChatMessage[] = screen1.messages.map((m, i) =>
  i === 1 && m.role === "assistant" ? { ...m, error: { code: "llm_unreachable", params: { url: "http://127.0.0.1:9931/v1" } } } : m,
);

/** The block with the design's text: the app says «Сервер модели … не отвечает, ход остановлен» (GUI-013's text). */
function Screen15Error() {
  const { t } = useTranslation();
  return (
    <TurnErrorBlock
      title={t("modelDown.title", { connection: "llama.app" })}
      meta="ECONNREFUSED 127.0.0.1:9931"
      actions={
        <>
          <Button variant="inverse" size="sm">
            {t("modelDown.retry")}
          </Button>
          <Button variant="secondary" size="sm">
            {t("modelChange.button")}
          </Button>
        </>
      }
    >
      Ход остановился после шага 2 из 5. Два чипа на этой модели ждут подключения и продолжат сами, когда сервер вернётся
    </TurnErrorBlock>
  );
}

const screen15Items: TranscriptItem[] = patch(
  transcriptItems(state(screen15Messages, Object.values(screen1.toolCalls))).filter((it) => it.kind !== "turnError"),
  {
    summary: { [toolCallKey(1, "c1")]: "23 passed · 4.1 s" },
    after: { [toolCallKey(1, "c1")]: screen15ChipsItem },
  },
).concat({ kind: "custom", key: "model-down", node: <Screen15Error /> });

function Screen15() {
  return (
    <WindowLayer>
      <AppShell
        sidebar={
          <Sidebar
            tree={<SessionTree projects={groupProjects(SESSIONS_15, HOME)} activeId={ACTIVE} />}
            footerExtra={<ArchiveRow />}
          />
        }
        chat={
          <ChatCard
            header={<ChatHeader title={TITLE} branch={DAEMON_BRANCH} onMenu={noop} panelTabs={<EnvTabIcon />} />}
            transcript={<TranscriptView items={screen15Items} />}
            composer={<Composer placeholder="Ответить или поставить задачу" online={false} send="disabled" />}
          />
        }
      />
    </WindowLayer>
  );
}

/** Column of screen 15 at window 496, 109; the error block at 496, 639. */
export const modelDownScreen: StandScreen = {
  id: "model-down-15",
  title: "Сервер модели недоступен (экран 15)",
  task: "GUI-015",
  preview: "15-model-down",
  only: [[0, 0, 281, 901], previewRect([280, 8, 1152, 884])],
  ignore: [
    ...headerM3(1152),
    // «Подключения» is not in the app (Decisions, docs/prd/gui.md: no buttons that do nothing); «Сменить
    // модель» came back with POLISH-085 and is compared.
    previewRect([736, 731, 108, 28], 1),
    // The chat navigation beads (M3).
    previewRect([294, 390, 16, 126], 2),
    // The composer: mode and model under the box (GUI-031, Decisions 2026-11-24).
    COMPOSER_15,
    // Sidebar rows: the status sign on the right (GUI-033, Decisions 2026-11-24).
    ...rowContent(),
  ],
  render: () => <Screen15 />,
};

/** The block as the app draws it (i18n body, «Повторить» only): a stand page to look at, not compared. */
export const modelDownApp: StandScreen = {
  id: "model-down-app",
  title: "Сервер модели недоступен: блок приложения (без сверки)",
  task: "GUI-015",
  render: () => (
    <AppShell
      sidebar={<Sidebar tree={<SessionTree projects={groupProjects(SESSIONS_15, HOME)} activeId={ACTIVE} />} />}
      chat={
        <ChatCard
          header={<ChatHeader title={TITLE} branch={DAEMON_BRANCH} onMenu={noop} panelTabs={<EnvTabIcon />} />}
          transcript={
            <TurnErrorContext.Provider value={{ itemKey: "m1-error", onRetry: noop, onChangeModel: noop, onOpenConnections: noop }}>
              <TranscriptView items={transcriptItems(state(screen15Messages, Object.values(screen1.toolCalls)))} />
            </TurnErrorContext.Provider>
          }
          composer={<Composer placeholder="Ответить или поставить задачу" online={false} send="disabled" />}
        />
      }
    />
  ),
};

export const gui015Screens: StandScreen[] = [rightPanelScreen1, daemonDownScreen, modelDownScreen, modelDownApp];

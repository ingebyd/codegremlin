// GUI-014 stand screens: the composer of screen 1, the new session (screen 4) and the first launch
// (screen 20). Fixture text is the design's. Only the chat body is compared: the sidebar and the chat
// header belong to GUI-012, the transcript of screen 1 to GUI-013.
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChatCard, ChatTitle } from "@/features/chat/ChatCard";
import { ComposerFrame, Spacer } from "@/features/composer/ComposerFrame";
import { AttachButton, FolderButton, KeyHint, ModeLabel, ModelButton, PickModelButton, QueueBar, SendButton } from "@/features/composer/controls";
import { ComposerBar, ComposerColumn, ComposerWrap, EmptyChat } from "@/features/composer/layout";
import type { ConnectionInfo, ModelInfo } from "@code-gremlin/client";
import { buildCatalog } from "@/features/composer/catalog";
import { ModelMenu, type ModelMenuGroup } from "@/features/composer/ModelMenu";
import { Field, ModelValue, ModeValue, NewSessionForm, ProjectValue, ValueText } from "@/features/composer/NewSessionForm";
import cs from "@/features/composer/Composer.module.css";
import { RightPanel } from "@/features/right-panel/RightPanel";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { AppShell } from "@/shell/AppShell";
import { Button, Toggle } from "@/ui";
import { previewRect } from "../Patch";
import type { StandScreen } from "../types";

const noop = () => {};

/** Chat body under the header of a chat card between the sidebar and the window edge (screens 4, 20). */
const CHAT_BODY_WIDE = previewRect([280, 60, 1152, 832]);

/**
 * Stand only (GUI-031): the composer column is 84 tall (box 48, gap 8, row 28) where the preview's box
 * is 85. Lifting it by that pixel keeps what stands above it (queue bar, bottom-anchored transcript)
 * where the preview has it, so those stay compared.
 */
export function ComposerLift({ children }: { children: ReactNode }) {
  return <div style={{ paddingBottom: 1 }}>{children}</div>;
}

function Screen1Composer() {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  return (
    <AppShell
      sidebar={<Sidebar />}
      chat={
        <ChatCard
          composer={
            <ComposerLift>
              <ComposerWrap>
                <QueueBar count={1} first="И добавь в resume проверку версии схемы, если она старше 0003" />
                <ComposerColumn>
                  <ComposerFrame
                    value={text}
                    onChange={setText}
                    placeholder={t("composer.placeholderRunning")}
                    leading={<AttachButton />}
                    send={<SendButton state="running" onStop={noop} />}
                  />
                  <ComposerBar left={<ModeLabel mode="auto" />} right={<ModelButton model="qwen3.8-27b" connection="llama.app" online />} />
                </ComposerColumn>
              </ComposerWrap>
            </ComposerLift>
          }
        />
      }
      rightPanel={<RightPanel />}
    />
  );
}

export const composerScreen1: StandScreen = {
  id: "composer-1",
  title: "Поле ввода и очередь (экран 1)",
  task: "GUI-014",
  preview: "1-expanded",
  // Queue bar 332,749 720x36 and the composer 332,791 720x85 in window coordinates. The composer
  // differs from the preview by the user's decision (GUI-031, Decisions 2026-11-24: mode and model
  // under the box), so only the queue bar is compared; the new column is 84 tall instead of 85, and
  // the stand lifts it by that pixel (`ComposerLift`) so the bar stands where the preview has it.
  // Since POLISH-082 (user's decision 2026-11-26) the bar and the box are 20 wider on each side than
  // the preview's (312-1072, text 20 in): the compared bar differs at its ends and in its text's place.
  only: [previewRect([332, 749, 720, 36])],
  render: () => <Screen1Composer />,
};

function Screen4NewSession() {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  return (
    <AppShell
      sidebar={<Sidebar />}
      chat={
        <ChatCard
          header={<ChatTitle>{t("chat.newSessionTitle")}</ChatTitle>}
          transcript={
            <NewSessionForm
              title={t("newSession.title", { project: "coding-agent" })}
              subtitle={t("newSessionM3.subtitle")}
              fields={
                <>
                  <Field label={t("newSession.project")} hint="Git-репозиторий, ветка main, чистое дерево">
                    <ProjectValue name="coding-agent" path="~/dev/Coding-Agent" onPickFolder={noop} />
                  </Field>
                  <Field label={t("newSession.model")} hint="Загружена, контекст 64k">
                    <ModelValue model="qwen3.8-27b" connection="llama.app" online onClick={noop} />
                  </Field>
                  <Field label={t("newSessionM3.chipModel")} hint="Быстрая MoE: чипы не ждут основную модель">
                    <ModelValue model="qwen3.8-30b-a3b" connection="llama.app" dot={false} onClick={noop} />
                  </Field>
                  <Field label={t("newSession.permissions")} hint="Чтение, правки и тесты без вопросов. Сеть, удаление и всё вне worktree спрашивает">
                    <ModeValue mode="auto" />
                  </Field>
                  <Field label={t("newSessionM3.branch")} hint="Выключено: новый worktree и ветка agent/<slug> от main">
                    <Toggle checked={false} onChange={noop} label={t("newSessionM3.inPlace")} />
                    <ValueText>{t("newSessionM3.inPlace")}</ValueText>
                  </Field>
                </>
              }
              composer={
                <ComposerFrame
                  value={text}
                  onChange={setText}
                  placeholder="Опишите задачу. Независимые части агент вынесет в чипы"
                  minTextHeight={60}
                  controls={
                    <>
                      <AttachButton />
                      <Spacer />
                      <KeyHint>⌘↵</KeyHint>
                      <Button variant="primary">{t("composer.start")}</Button>
                    </>
                  }
                />
              }
            />
          }
        />
      }
    />
  );
}

export const newSessionScreen: StandScreen = {
  id: "new-session-4",
  title: "Новая сессия (экран 4)",
  task: "GUI-014",
  preview: "4-new-session",
  only: [CHAT_BODY_WIDE],
  render: () => <Screen4NewSession />,
};

/**
 * The design's list built the way the app builds it (CONN-040, `buildCatalog`): a llama.app connection
 * with three models, an LM Studio connection whose server is off.
 */
function useFirstLaunchGroups(): readonly ModelMenuGroup[] {
  const { t } = useTranslation();
  const conn = (c: Pick<ConnectionInfo, "id" | "type" | "displayName" | "url">): ConnectionInfo => ({
    format: "chat",
    formats: ["chat", "responses", "messages"],
    kind: "local",
    limit: 2,
    hasKey: false,
    ...c,
  });
  const model = (id: string, k: number, loaded?: boolean): ModelInfo => ({ id, contextWindow: k * 1024, ...(loaded ? { loaded } : {}) });
  return buildCatalog(t, {
    connections: {
      loaded: true,
      defaultConnectionId: "local",
      list: [
        conn({ id: "local", type: "llama.app", displayName: "llama.app", url: "http://127.0.0.1:9931/v1" }),
        conn({ id: "lmstudio", type: "lmstudio", displayName: "LM Studio", url: "http://127.0.0.1:1234/v1" }),
      ],
    },
    scans: {
      local: {
        id: "local",
        online: true,
        reachable: true,
        canLoad: false,
        models: [model("qwen3.8-27b-instruct-q5", 64, true), model("qwen3.8-30b-a3b-q4", 128), model("gemma-4-12b-it-q6", 32)],
      },
      lmstudio: { id: "lmstudio", online: false, reachable: false, canLoad: true, models: [], hint: { code: "lmstudio_server_off", params: { port: 1234 } } },
    },
    discovery: { loaded: true, servers: [], hints: [] },
    models: { loaded: true, models: [], defaultModel: null, llmUrl: "http://127.0.0.1:9931/v1", llmOnline: true },
  }).groups;
}

/**
 * GUI-031 put the composer 35 lower than screen 20 has it, and the list's right edge on the model button
 * (40 further right than the preview's list), and POLISH-082 made the column 20 wider on each side
 * (20 more): the menu check moves the list back by that much.
 */
const MENU_SHIFT = { x: -60, y: -35 };

function Screen20FirstLaunch({ menuShift }: { menuShift?: { x: number; y: number } }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const groups = useFirstLaunchGroups();
  return (
    <AppShell
      sidebar={<Sidebar />}
      chat={
        <ChatCard
          header={<ChatTitle>{t("chat.newSessionTitle")}</ChatTitle>}
          transcript={<EmptyChat text={t("newSession.emptyChat")} />}
          composer={
            <ComposerWrap>
              <ComposerColumn
                overlay={
                  <ModelMenu
                    className={cs.menuAbove}
                    style={menuShift ? { transform: `translate(${menuShift.x}px, ${menuShift.y}px)` } : undefined}
                    groups={groups}
                    onSelect={noop}
                    onRediscover={noop}
                    onAddConnection={noop}
                  />
                }
              >
                <ComposerFrame
                  value={text}
                  onChange={setText}
                  placeholder={t("composer.placeholderNew")}
                  leading={<AttachButton />}
                  send={<SendButton state="disabled" />}
                />
                <ComposerBar
                  left={
                    <>
                      <ModeLabel mode="auto" />
                      <FolderButton onClick={noop} />
                    </>
                  }
                  right={<PickModelButton open />}
                />
              </ComposerColumn>
            </ComposerWrap>
          }
        />
      }
    />
  );
}

export const firstLaunchScreen: StandScreen = {
  id: "first-launch-20",
  title: "Первый запуск: модель и папка (экран 20)",
  task: "GUI-014, GUI-031",
  preview: "20-first-launch",
  only: [CHAT_BODY_WIDE],
  // GUI-031 (Decisions 2026-11-24): the composer, its row and the model list over it with its shadow
  // stand 35 lower than in the preview (box 48 instead of 85, mode in the folder row), and the empty
  // chat's line, centered in the taller transcript, 17.5 lower. POLISH-082: the composer column is 760
  // (476-1236), 20 past the preview's box on each side. The rest of the chat body is compared.
  ignore: [previewRect([476, 452, 790, 428], 2), previewRect([700, 340, 320, 44])],
  render: () => <Screen20FirstLaunch />,
};

/**
 * CONN-040: the model list of screen 20 on its own, built by `buildCatalog` from connections and scans.
 * The list goes back to the preview's place (GUI-031 moved it with the composer); only its box is compared.
 */
export const firstLaunchMenuScreen: StandScreen = {
  id: "first-launch-20-menu",
  title: "Первый запуск: меню моделей по подключениям (экран 20, CONN-040)",
  task: "CONN-040",
  preview: "20-first-launch",
  only: [previewRect([750, 474, 420, 270])],
  render: () => <Screen20FirstLaunch menuShift={MENU_SHIFT} />,
};

export const composerScreens = [composerScreen1, newSessionScreen, firstLaunchScreen, firstLaunchMenuScreen];

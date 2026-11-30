// GUI-012 screens: sidebar and chat header (1), collapsed (2), floating sidebar (3), session menu (10),
// rename (11), delete (12), no projects (20); CHIP-025: the chip tree and the header of an open chip
// (17) and of a stopped one (18). Fixtures follow the text of design.pen. The design's branch pill,
// worktree note, archive row and the items of the menu and the dialog that the app does not have
// are left out of the comparison (see each screen's areas).
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { SessionMeta } from "@code-gremlin/client";
import { ChatCard } from "@/features/chat/ChatCard";
import { ChatHeader } from "@/features/chat-header/ChatHeader";
import { RightPanel } from "@/features/right-panel/RightPanel";
import { DeleteSessionDialog } from "@/features/sidebar/DeleteSessionDialog";
import { SessionMenu } from "@/features/sidebar/SessionMenu";
import { SessionTree, type MenuAnchor, type SessionTreeProps } from "@/features/sidebar/SessionTree";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { groupProjects } from "@/features/sidebar/tree";
import { WindowLayer } from "@/features/sidebar/WindowLayer";
import { AppShell } from "@/shell/AppShell";
import type { Rect, StandScreen } from "../types";
import s from "./sidebar.module.css";

export const HOME = "/Users/me";
export const AGENT = `${HOME}/dev/coding-agent`;
export const DOTFILES = `${HOME}/dotfiles`;

let created = 0;

export function session(id: string, title: string, status: SessionMeta["status"], recap: string, repoRoot = AGENT, parentId: string | null = null): SessionMeta {
  return {
    id,
    parentId,
    title,
    repoRoot,
    cwd: repoRoot,
    // Worktree sessions, as in the design: every row has its branch mark.
    branch: `agent/${id}`,
    isolation: "worktree",
    model: { connectionId: "llama", modelId: "qwen3.8-27b" },
    permissionMode: "auto",
    status,
    recap,
    // Fixtures are listed in the design's order: creation time keeps it.
    createdAt: ++created,
    updatedAt: 0,
  };
}

/** A chip of «Демон: протокол сессий» (`ACTIVE`). */
export const chip = (id: string, title: string, status: SessionMeta["status"], recap: string) => session(id, title, status, recap, AGENT, "daemon");

/** The four chips of «Демон» on screens 1, 3, 10-12 and 16-18; `tests` comes as the screen needs it. */
export const chipsOf = (tests: SessionMeta = chip("tests", "Тесты worktree-менеджера", "running", "pnpm test: 41 из 58")): SessionMeta[] => [
  tests,
  chip("parser", "Парсер ответа llama.app", "running", "Разбирает tool_calls в стриме"),
  chip("sqlite", "Схема SQLite для сессий", "done", "3 файла, готово к слиянию"),
  {
    ...chip("bash", "Обрезка вывода bash", "queued", ""),
    // The client writes «В очереди» (CHIP-025); the design says «В очереди, слот 4 из 4».
    queueReason: { code: "connection_busy", params: { connectionId: "local", connection: "local", limit: 2 } },
  },
];

/** The design's branch of «Демон: протокол сессий» (header pill, screens 1, 15, 16). */
export const DAEMON_BRANCH = "agent/daemon-protocol";

/** The design's sessions with «Демон» as `daemon` (its status and recap differ on screen 15). */
export const sessionsWith = (daemon: SessionMeta, chips: SessionMeta[] = chipsOf()): SessionMeta[] => [
  daemon,
  ...chips,
  session("profiles", "Профили моделей", "done", "Профиль qwen3.8-27b добавлен"),
  session("rules", "Настройки: правила Авто", "done", "denylist: curl, wget, sudo"),
  session("zshrc", "Обновить zshrc", "error", "git apply: конфликт в .zshrc", DOTFILES),
];
const SESSIONS = sessionsWith(session("daemon", "Демон: протокол сессий", "waiting", "Ждёт разрешения: pnpm add"));
const PROJECTS = groupProjects(SESSIONS, HOME);
export const ACTIVE = "daemon";

export function Tree(props: Partial<SessionTreeProps>) {
  return <SessionTree projects={PROJECTS} activeId={ACTIVE} {...props} />;
}

export const TITLE = SESSIONS[0]!.title;

function Window({ sidebar, collapsed, children }: { sidebar?: ReactNode; collapsed?: boolean; children?: ReactNode }) {
  return (
    <WindowLayer>
      <AppShell
        sidebar={sidebar}
        sidebarCollapsed={collapsed}
        chat={<ChatCard header={<ChatHeader title={TITLE} branch={DAEMON_BRANCH} collapsed={collapsed} onMenu={() => {}} />} />}
        rightPanel={<RightPanel />}
      />
      {children}
    </WindowLayer>
  );
}

/**
 * Opens the session menu of a row once it is laid out. The app puts it 4 under the «…» button; the
 * design draws it 56 under it (screen 10), and the stand follows the design (Decisions 2026-11-20).
 */
const DESIGN_MENU_DY = 56;
const DESIGN_BUTTON_BOTTOM = 27;
function MenuAsDesigned({ id }: { id: string }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    if (done.current) return;
    done.current = true;
    const row = document.querySelector<HTMLElement>(`[data-session-id="${id}"]`);
    const button = row?.querySelector<HTMLElement>('button[aria-haspopup="menu"]');
    if (!row || !button) return;
    // The design's button bottom: row padding 7 plus its 20 px head. The app's button box is cut to
    // the 17 px title line so the hovered row does not grow (GUI-032); the menu stays where drawn.
    const bottom = row.getBoundingClientRect().top + DESIGN_BUTTON_BOTTOM;
    setAnchor({ kind: "pointer", x: button.getBoundingClientRect().left - 2, y: bottom + DESIGN_MENU_DY });
  }, [id]);
  return anchor ? <SessionMenu anchor={anchor} onSelect={() => {}} onClose={() => {}} /> : null;
}

const noop = () => {};

// Areas, in preview pixels. Sidebar column of the window, and the header title, branch pill and «…»
// of screens 1, 10-12.
export const SIDEBAR: Rect = [0, 0, 281, 901];
export const TITLE_AREA: Rect = [281, 9, 420, 52];
/** «Архив» in the footer and the footer's top stroke above it: hidden while there is no archive. */
const FOOTER: Rect = [12, 812, 257, 46];

/**
 * Tops and heights of the session rows of screens 1, 3, 10-12 and 15-18 (window pixels, the same in
 * the preview): the root «Демон», its four chips, the other two sessions and «Обновить zshrc».
 */
const ROWS: ReadonlyArray<readonly [top: number, height: number]> = [
  [138, 49],
  [189, 49],
  [240, 49],
  [291, 49],
  [342, 49],
  [393, 49],
  [444, 49],
  [543, 49],
];
/** Screen 11: «Профили моделей» is renamed, 57 tall, the rows under it 8 lower. */
const ROWS_RENAME: typeof ROWS = ROWS.map(([top, h], i) => (i === 5 ? [top, 57] : i > 5 ? [top + 8, h] : [top, h]));

/**
 * The content of the session rows (title line and recap line, inside the row padding 7/8), left out of
 * the comparison: by the user's decision the status sign stands on the right in the place of «…», the
 * title and the recap start where the sign was (GUI-033, Decisions 2026-11-24). Row fills and strokes,
 * project rows and the rest of the sidebar stay compared.
 */
export const rowContent = (rows: typeof ROWS = ROWS): Rect[] => rows.map(([top, h]) => [20, top + 6, 242, h - 11]);

/**
 * Screen 3: the preview's floating sidebar has its rows 4 to the right and 6 lower than the app's
 * (GUI-017 geometry, Decisions 2026-11-20). The content of both: x 20..265, from the app's content top
 * (top + 7) to the preview's content bottom (top + 49). The app row's bottom stroke falls inside.
 */
const ROW_CONTENT_3: Rect[] = ROWS.map(([top, h]) => [20, top + 7, 245, h - 7]);

/**
 * Screen 10: the row content without the corner of the compared menu (x 237.., y 475..) that the row
 * «Настройки: правила Авто» (444) reaches into.
 */
const MENU_10: Rect = [237, 475, 239, 63];
const ROW_CONTENT_10: Rect[] = rowContent().flatMap(([x, y, w, h]): Rect[] => {
  const [mx, my] = MENU_10;
  if (y + h <= my || x + w <= mx) return [[x, y, w, h]];
  return [
    [x, y, mx - x, h],
    [mx, y, x + w - mx, my - y],
  ];
});

export const sidebarScreens: StandScreen[] = [
  {
    id: "sidebar-update",
    title: "Сайдбар: значок обновления у «Настройки» (нет в макете)",
    task: "REL-129",
    render: () => <Window sidebar={<Sidebar tree={<Tree />} update={{ version: "0.3.0", onInstall: () => {} }} forceUpdateHover />} />,
  },
  {
    id: "sidebar-version",
    title: "Сайдбар: версия приложения у «Настройки» без обновления (нет в макете)",
    task: "POLISH-138",
    render: () => <Window sidebar={<Sidebar tree={<Tree />} appVersion={{ version: "0.4.0" }} />} />,
  },
  {
    id: "sidebar-1",
    title: "Сайдбар и шапка чата (экран 1)",
    task: "GUI-012",
    preview: "1-expanded",
    only: [SIDEBAR, TITLE_AREA],
    ignore: [FOOTER, ...rowContent()],
    render: () => <Window sidebar={<Sidebar tree={<Tree />} />} />,
  },
  {
    id: "sidebar-2",
    title: "Сайдбар свёрнут: шапка чата (экран 2)",
    task: "GUI-012",
    preview: "2-collapsed",
    // Card corner and the header up to the end of the title; branch, note and panel are M3 / GUI-015.
    // Differs from the preview by the user's decision (GUI-017, Decisions 2026-11-20): the traffic
    // lights stay where screen 1 has them and the header is 40 tall, on their line.
    only: [[0, 0, 378, 62]],
    render: () => <Window collapsed />,
  },
  {
    id: "sidebar-3",
    title: "Сайдбар при наведении (экран 3)",
    task: "GUI-012",
    preview: "3-hover",
    // The floating sidebar and the tooltip; the chat under it is other tasks'. Differs from the
    // preview by the user's decision (GUI-017, Decisions 2026-11-20): the docked sidebar's geometry
    // (264, padding 4) under the fixed traffic lights, the tooltip on that title bar.
    only: [
      [7, 7, 275, 887],
      [289, 20, 168, 31],
    ],
    ignore: [[16, 808, 257, 46], ...ROW_CONTENT_3],
    render: () => (
      <Window collapsed>
        <div className={s.overlay}>
          <Sidebar overlay forceToggleHover tree={<Tree />} />
        </div>
      </Window>
    ),
  },
  {
    id: "sidebar-10",
    title: "Меню строки сессии (экран 10)",
    task: "GUI-012",
    preview: "10-session-menu",
    only: [SIDEBAR, TITLE_AREA, MENU_10],
    // Below «Показать в Finder» the design has copy branch, stop and archive (not in M2).
    ignore: [FOOTER, [236, 538, 45, 130], ...ROW_CONTENT_10],
    render: () => (
      <Window sidebar={<Sidebar tree={<Tree forceHoverId="profiles" menuFor="profiles" onMenu={noop} />} />}>
        <MenuAsDesigned id="profiles" />
      </Window>
    ),
  },
  {
    id: "sidebar-11",
    title: "Переименование (экран 11)",
    task: "GUI-012",
    preview: "11-rename",
    only: [SIDEBAR, TITLE_AREA],
    ignore: [FOOTER, ...rowContent(ROWS_RENAME)],
    render: () => <Window sidebar={<Sidebar tree={<Tree renamingId="profiles" />} />} />,
  },
  {
    id: "sidebar-12",
    title: "Удаление сессии (экран 12)",
    task: "GUI-012",
    preview: "12-delete",
    // Sidebar under the scrim and the dialog title; the design's body, options and archive link
    // are not in M2, so the rest of the dialog has another height.
    only: [SIDEBAR, TITLE_AREA, [479, 249, 483, 52]],
    ignore: [FOOTER, ...rowContent()],
    render: () => (
      <Window sidebar={<Sidebar tree={<Tree />} />}>
        <DeleteSessionDialog title={TITLE} onConfirm={noop} onCancel={noop} />
      </Window>
    ),
  },
  {
    // GUI-032 check (`check:row-hover`): screen 1 with the row menu, so hovering the open root
    // session shows its «…».
    id: "sidebar-row-menu",
    title: "Сайдбар экрана 1 с меню строк (проверка GUI-032, без превью)",
    task: "GUI-032",
    render: () => <Window sidebar={<Sidebar tree={<Tree onMenu={noop} />} />} />,
  },
  {
    // GUI-033 check (`check:row-hover`): the row menu open on «Профили моделей» with no forced hover,
    // as the app has it after a click on «…»: the row keeps «…» while the pointer is away.
    id: "sidebar-menu-open",
    title: "Меню строки открыто, без наведения (проверка GUI-033, без превью)",
    task: "GUI-033",
    render: () => (
      <Window sidebar={<Sidebar tree={<Tree menuFor="profiles" onMenu={noop} />} />}>
        <MenuAsDesigned id="profiles" />
      </Window>
    ),
  },
  {
    id: "sidebar-drag",
    title: "Перетаскивание проекта (НЕТ В МАКЕТЕ: решение 2026-11-20)",
    task: "GUI-012",
    render: () => <Window sidebar={<Sidebar tree={<Tree dragPreview={{ root: DOTFILES, insertAt: 0 }} />} />} />,
  },
  {
    id: "sidebar-20",
    title: "Проектов пока нет (экран 20)",
    task: "GUI-012",
    preview: "20-first-launch",
    only: [[12, 104, 257, 70]],
    render: () => (
      <AppShell sidebar={<Sidebar tree={<SessionTree projects={[]} activeId={null} />} />} chat={<ChatCard header={<ChatHeader title={null} />} />} />
    ),
  },
];

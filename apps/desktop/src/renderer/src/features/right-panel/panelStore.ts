// Right panel state (DESIGN-SPEC 8, GUI-015): open or closed, its width per tab, the collapsed
// blocks. Remembered for all sessions in Electron userData (UiPrefs.rightPanel), like the sidebar's
// project order.
import { create } from "zustand";
import type { RightPanelPrefs } from "../../../../shared/api";

/**
 * Tabs: «Среда» of a session, «Изменения» of a session with a folder in git (PANEL-093, DESIGN-SPEC 8.2),
 * «Чип» of an open chip (CHIP-026, DESIGN-SPEC 8.4), «Терминал» of a root session (PANEL-094, DESIGN-SPEC 8.3).
 */
export type PanelTabId = "env" | "chip" | "changes" | "terminal";

const TABS: readonly PanelTabId[] = ["env", "chip", "changes", "terminal"];

/** DESIGN-SPEC 8: 320 by default, at least 280, at most half the window. */
export const PANEL_WIDTH = { default: 320, min: 280 } as const;

/** Width of a tab nobody resized yet (DESIGN-SPEC 8): Среда 320, Изменения and Терминал 560. */
export const TAB_WIDTH: Record<PanelTabId, number> = { env: PANEL_WIDTH.default, chip: PANEL_WIDTH.default, changes: 560, terminal: 560 };

/**
 * Window layout around the panel (AppShell): the open sidebar (`--sidebar-w`) with its gap, 8 from
 * the window edges and 8 between the chat card and the panel (`--gap-window`), and the narrowest chat
 * card next to the panel (Decisions, after GUI-015).
 */
export const SIDEBAR_WIDTH = 264;
export const WINDOW_GAP = 8;
export const CHAT_MIN_WIDTH = 520;

interface PanelState {
  open: boolean;
  tab: PanelTabId;
  widths: Partial<Record<PanelTabId, number>>;
  collapsed: readonly string[];
}

export const usePanelStore = create<PanelState>(() => ({ open: false, tab: "env", widths: {}, collapsed: [] }));

function save() {
  const { open, widths, collapsed } = usePanelStore.getState();
  window.agent?.prefs.save({ rightPanel: { open, widths: { ...widths }, collapsed: [...collapsed] } });
}

/**
 * Widest panel (Decisions, after GUI-015): half the window, and no wider than leaves the chat card 520
 * next to the sidebar (open or collapsed) and the window gaps; never below 280 (then the chat card
 * gives way: at the smallest window, 1072 with the sidebar open, it is 496).
 */
export function panelMaxWidth(windowWidth: number, sidebarOpen: boolean): number {
  const taken = 3 * WINDOW_GAP + (sidebarOpen ? SIDEBAR_WIDTH + WINDOW_GAP : 0) + CHAT_MIN_WIDTH;
  return Math.max(PANEL_WIDTH.min, Math.min(Math.floor(windowWidth / 2), windowWidth - taken));
}

/** Width of the panel in a window `windowWidth` wide: the remembered one, kept within 280 and `panelMaxWidth`. */
export function panelWidth(stored: number | undefined, windowWidth: number, sidebarOpen: boolean, fallback: number = PANEL_WIDTH.default): number {
  const max = panelMaxWidth(windowWidth, sidebarOpen);
  return Math.min(max, Math.max(PANEL_WIDTH.min, Math.round(stored ?? fallback)));
}

export const panelActions = {
  /** From the remembered prefs at launch. */
  load(p: RightPanelPrefs | undefined) {
    if (!p) return;
    usePanelStore.setState({
      open: p.open ?? false,
      widths: Object.fromEntries(TABS.flatMap((tab) => (p.widths?.[tab] !== undefined ? [[tab, p.widths[tab]]] : []))),
      collapsed: p.collapsed ?? [],
    });
  },
  toggle() {
    usePanelStore.setState((st) => ({ open: !st.open }));
    save();
  },
  /** The tab of a session the user picked (not remembered between launches). */
  setTab(tab: PanelTabId) {
    usePanelStore.setState({ tab });
  },
  /** «Коммит» of the «Изменения» block (PANEL-093): the panel open on «Изменения». */
  showChanges() {
    usePanelStore.setState({ open: true, tab: "changes" });
    save();
  },
  /** While dragging the edge: `persist` once the drag ends. */
  setWidth(tab: PanelTabId, width: number, persist: boolean) {
    usePanelStore.setState((st) => ({ widths: { ...st.widths, [tab]: width } }));
    if (persist) save();
  },
  toggleBlock(id: string) {
    usePanelStore.setState((st) => ({ collapsed: st.collapsed.includes(id) ? st.collapsed.filter((x) => x !== id) : [...st.collapsed, id] }));
    save();
  },
};

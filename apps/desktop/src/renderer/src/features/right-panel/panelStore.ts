// Right panel state (DESIGN-SPEC 8, GUI-015): open or closed, its width (one for all tabs, DES-148), the
// collapsed blocks. Remembered for all sessions in Electron userData (UiPrefs.rightPanel), like the sidebar's
// project order.
import { create } from "zustand";
import type { RightPanelPrefs } from "../../../../shared/api";

/**
 * Tabs: «Среда» of a session, «Изменения» of a session with a folder in git (PANEL-093, DESIGN-SPEC 8.2),
 * «Чип» of an open chip (CHIP-026, DESIGN-SPEC 8.4), «Терминал» of a root session (PANEL-094, DESIGN-SPEC 8.3),
 * «Браузер» of the window, whatever session is open (BRW-154), «Холст» of a session (CNV-169).
 */
export type PanelTabId = "env" | "chip" | "changes" | "terminal" | "preview" | "browser" | "canvas";

/** DESIGN-SPEC 8: 320 by default, at least 280, at most half the window. */
export const PANEL_WIDTH = { default: 320, min: 280 } as const;

/**
 * Key of the one width in the remembered `RightPanelPrefs.widths` (DES-148). Before DES-148 that record held a
 * width per tab id; main keeps the record as it is, so the one width lives there under its own key.
 */
export const PANEL_WIDTH_KEY = "panel";

/** The HTML file the «Просмотр» tab shows (DES-144): the tool's path in a session, until another card is clicked. */
export interface PreviewTarget {
  sessionId: string;
  path: string;
}

/** The canvas file «Холст» shows (CNV-169): picked by the user, later opened by the agent (`canvas_show`, CNV-171). */
export interface CanvasTarget {
  sessionId: string;
  path: string;
}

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
  /** The width the user dragged the panel to, the same on every tab (DES-148); none until the first resize. */
  width: number | undefined;
  collapsed: readonly string[];
  /** The file of the «Просмотр» tab (DES-144), not remembered between launches. */
  preview: PreviewTarget | null;
  /** The canvas of «Холст» (CNV-169), not remembered between launches; none: the first of the session's folder. */
  canvas: CanvasTarget | null;
}

export const usePanelStore = create<PanelState>(() => ({ open: false, tab: "env", width: undefined, collapsed: [], preview: null, canvas: null }));

function save() {
  const { open, width, collapsed } = usePanelStore.getState();
  window.agent?.prefs.save({ rightPanel: { open, widths: width !== undefined ? { [PANEL_WIDTH_KEY]: width } : {}, collapsed: [...collapsed] } });
}

const isWidth = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

/**
 * The one width from the remembered `widths` (DES-148): its own key, else, from the format before DES-148
 * (a width per tab id), the largest stored one, since the tab last active is not remembered between launches.
 */
export function storedPanelWidth(widths: Record<string, number> | undefined): number | undefined {
  if (!widths) return undefined;
  const own = widths[PANEL_WIDTH_KEY];
  if (isWidth(own)) return own;
  const old = Object.values(widths).filter(isWidth);
  return old.length > 0 ? Math.max(...old) : undefined;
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
export function panelWidth(stored: number | undefined, windowWidth: number, sidebarOpen: boolean): number {
  const max = panelMaxWidth(windowWidth, sidebarOpen);
  return Math.min(max, Math.max(PANEL_WIDTH.min, Math.round(stored ?? PANEL_WIDTH.default)));
}

export const panelActions = {
  /** From the remembered prefs at launch. */
  load(p: RightPanelPrefs | undefined) {
    if (!p) return;
    usePanelStore.setState({
      open: p.open ?? false,
      width: storedPanelWidth(p.widths),
      collapsed: p.collapsed ?? [],
    });
  },
  /**
   * A click on a tab's icon in the chat header (POLISH-168): the panel open on that tab; on the tab it already
   * shows (`shown`, which may differ from the picked one), closed.
   */
  pick(tab: PanelTabId, shown: PanelTabId) {
    usePanelStore.setState((st) => (st.open && shown === tab ? { open: false } : { open: true, tab }));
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
  /** A click on an HTML card (DES-144): the panel open on «Просмотр» of that file. */
  showPreview(target: PreviewTarget) {
    usePanelStore.setState({ open: true, tab: "preview", preview: { ...target } });
    save();
  },
  /** The agent opened a page, or its browser call was clicked (BRW-157): the panel open on «Браузер». */
  showBrowser() {
    usePanelStore.setState({ open: true, tab: "browser" });
    save();
  },
  /** The canvas «Холст» shows (CNV-169): the picker, a new canvas. */
  pickCanvas(target: CanvasTarget) {
    usePanelStore.setState({ canvas: { ...target } });
  },
  /** The panel open on «Холст», on `target` when given (CNV-169; the agent's `canvas_show` later, CNV-171). */
  showCanvas(target?: CanvasTarget) {
    usePanelStore.setState(target ? { open: true, tab: "canvas", canvas: { ...target } } : { open: true, tab: "canvas" });
    save();
  },
  /** «×» of the «Просмотр» tab: back to «Среда». */
  closePreview() {
    usePanelStore.setState((st) => ({ preview: null, tab: st.tab === "preview" ? "env" : st.tab }));
  },
  /** While dragging the edge, on any tab: `persist` once the drag ends. */
  setWidth(width: number, persist: boolean) {
    usePanelStore.setState({ width });
    if (persist) save();
  },
  toggleBlock(id: string) {
    usePanelStore.setState((st) => ({ collapsed: st.collapsed.includes(id) ? st.collapsed.filter((x) => x !== id) : [...st.collapsed, id] }));
    save();
  },
};

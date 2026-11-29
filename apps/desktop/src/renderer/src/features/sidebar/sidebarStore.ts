// Window state of the sidebar (GUI-012): collapsed or not, the floating sidebar, the row being
// renamed, the open session menu and the delete dialog. Window-local, so zustand outside React.
import { create } from "zustand";
import type { SidebarMode } from "../../../../shared/api";
import type { MenuAnchor } from "./SessionTree";

export interface SidebarState {
  /** ⌘B: the sidebar is hidden and its controls are in the chat header. */
  collapsed: boolean;
  /** Collapsed only: the sidebar floats over the window (pointer at the left edge). */
  overlayOpen: boolean;
  renamingId: string | null;
  menu: { sessionId: string; anchor: MenuAnchor } | null;
  /** Session the delete dialog asks about. */
  deletingId: string | null;
  /** Project order the user dragged (repoRoot paths), remembered in userData. */
  projectOrder: string[];
  /** Projects whose sessions are hidden (POLISH-081): repoRoot paths and `SCRATCH_GROUP`, remembered in userData. */
  collapsedProjects: string[];
  /** «Чат / Проекты» (POLISH-113): what the sidebar lists, remembered in userData. */
  mode: SidebarMode;
}

export const useSidebarStore = create<SidebarState>(() => ({
  collapsed: false,
  overlayOpen: false,
  renamingId: null,
  menu: null,
  deletingId: null,
  projectOrder: [],
  collapsedProjects: [],
  mode: "projects",
}));

const set = useSidebarStore.setState;

export const sidebarActions = {
  toggleCollapsed() {
    set((s) => ({ collapsed: !s.collapsed, overlayOpen: false }));
  },
  showOverlay(open: boolean) {
    set((s) => (s.collapsed ? { overlayOpen: open } : {}));
  },
  openMenu(sessionId: string, anchor: MenuAnchor) {
    set({ menu: { sessionId, anchor } });
  },
  closeMenu() {
    set({ menu: null });
  },
  /** Starts renaming in the row; a collapsed sidebar floats out to show the field. */
  startRename(sessionId: string) {
    set((s) => ({ renamingId: sessionId, menu: null, overlayOpen: s.collapsed ? true : s.overlayOpen }));
  },
  endRename() {
    set({ renamingId: null });
  },
  askDelete(sessionId: string) {
    set({ deletingId: sessionId, menu: null });
  },
  endDelete() {
    set({ deletingId: null });
  },
  /** Saves the dragged order for the next launch. */
  setProjectOrder(order: string[]) {
    set({ projectOrder: order });
    window.agent?.prefs.save({ projectOrder: order });
  },
  /** Switches the sidebar between chats and projects (POLISH-113) and saves it for the next launch. */
  setMode(mode: SidebarMode) {
    if (useSidebarStore.getState().mode === mode) return;
    set({ mode, menu: null, renamingId: null });
    window.agent?.prefs.save({ sidebarMode: mode });
  },
  /** Collapses or expands a project (its group key) and saves the list for the next launch. */
  toggleProject(root: string) {
    const was = useSidebarStore.getState().collapsedProjects;
    const next = was.includes(root) ? was.filter((r) => r !== root) : [...was, root];
    set({ collapsedProjects: next });
    window.agent?.prefs.save({ collapsedProjects: next });
  },
};

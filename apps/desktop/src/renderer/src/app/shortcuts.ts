// Key hints shown in keycaps and menus. They are the same in every language, so they live here and
// not in the dictionaries.
import { windowsPaths } from "@/paths";

/** ⌘, or Ctrl on Windows (WIN-249). */
export const shortcuts = (windows: boolean) => {
  const mod = windows ? "Ctrl+" : "⌘";
  return {
    newSession: `${mod}N`,
    settings: `${mod},`,
    toggleSidebar: `${mod}B`,
    // Session menu and rename field (GUI-012).
    enter: "↵",
    escape: "esc",
    deleteSession: `${mod}⌫`,
    /** Start a new session from the form (screen 4); queue a message while the agent works. */
    start: `${mod}↵`,
  } as const;
};

export const SHORTCUTS = shortcuts(windowsPaths());

/** Whether the event has the system's key for shortcuts held, and of the other one nothing. */
export const modKey = (e: { metaKey: boolean; ctrlKey: boolean }, windows = windowsPaths()): boolean => (windows ? e.ctrlKey && !e.metaKey : e.metaKey && !e.ctrlKey);

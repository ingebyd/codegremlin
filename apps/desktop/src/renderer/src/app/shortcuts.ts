// Key hints shown in keycaps and menus. They are the same in every language, so they live here and
// not in the dictionaries.
export const SHORTCUTS = {
  newSession: "⌘N",
  settings: "⌘,",
  toggleSidebar: "⌘B",
  // Session menu and rename field (GUI-012).
  enter: "↵",
  escape: "esc",
  deleteSession: "⌘⌫",
  /** Start a new session from the form (screen 4); queue a message while the agent works. */
  start: "⌘↵",
} as const;

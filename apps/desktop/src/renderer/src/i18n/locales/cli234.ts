// Strings of CLI-234: the «CLI» mark of a sidebar row for a session the command line created, and the strip while the
// app replaces a daemon of an older app version. Spread into ru.ts and en.ts; kept apart so parallel chip tasks do not
// edit the same lines.

export const cli234Ru = {
  cliMark: {
    /** The mark itself, on the right of the title. */
    text: "CLI",
    /** Its tooltip. */
    title: "Создана из командной строки",
    /** The row's name for screen readers: the title (with the chip count) and where it came from. */
    label: "{{label}}, из командной строки",
  },
  /** The strip while the app replaces a daemon of an older app version (one an older CLI started). */
  daemonUpgrade: {
    /** The daemon is busy: it is restarted once its work is done. */
    waiting: "Готов новый демон: он заменит текущий, когда работа закончится",
    /** The short break while the new daemon comes up. */
    restarting: "Переключаюсь на демон этой версии приложения…",
  },
};

export const cli234En: typeof cli234Ru = {
  cliMark: {
    text: "CLI",
    title: "Created from the command line",
    label: "{{label}}, from the command line",
  },
  daemonUpgrade: {
    waiting: "A newer daemon is ready: it takes over once the current work is done",
    restarting: "Switching to the daemon of this app version…",
  },
};

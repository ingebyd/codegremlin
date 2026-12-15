// Strings of PANEL-094: the «Терминал» tab of the right panel (DESIGN-SPEC 8.3): the shell tabs, «+», the line
// about the agent, the errors of opening a shell by code. Spread into ru.ts and en.ts under a key of its own.

export const panel094Ru = {
  terminal: {
    tab: "Терминал",
    shells: "Оболочки",
    new: "Новая оболочка",
    close: "Закрыть {{name}}",
    opening: "Оболочка запускается…",
    none: "Оболочек нет. «+» откроет новую",
    hintWorktree: "Ваша оболочка в worktree сессии. Агент её не видит и в ней не работает",
    hintFolder: "Ваша оболочка в папке сессии. Агент её не видит и в ней не работает",
    /** Windows without Git for Windows (WIN-247). */
    gitMissing: "Git для Windows не найден: агент не может выполнять команды (после установки перезапуск не нужен)",
    gitDownload: "Скачать Git для Windows",
    error: {
      session_unknown: "Оболочка не открылась: нет связи с демоном, папка сессии неизвестна",
      folder_missing: "Оболочка не открылась: папки сессии нет ({{detail}})",
      spawn_failed: "Оболочка не запустилась: {{detail}}",
    },
  },
};

export const panel094En: typeof panel094Ru = {
  terminal: {
    tab: "Terminal",
    shells: "Shells",
    new: "New shell",
    close: "Close {{name}}",
    opening: "Starting the shell…",
    none: "No shells. «+» opens one",
    hintWorktree: "Your shell in the session's worktree. The agent does not see it or work in it",
    hintFolder: "Your shell in the session's folder. The agent does not see it or work in it",
    gitMissing: "Git for Windows was not found: the agent cannot run commands (no restart needed after you install it)",
    gitDownload: "Download Git for Windows",
    error: {
      session_unknown: "The shell did not open: no connection to the daemon, the session's folder is unknown",
      folder_missing: "The shell did not open: the session's folder is missing ({{detail}})",
      spawn_failed: "The shell did not start: {{detail}}",
    },
  },
};

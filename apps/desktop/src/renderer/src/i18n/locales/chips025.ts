// Strings of the chip tree in the sidebar and the header of an open chip (CHIP-025).
// Spread into ru.ts and en.ts; kept apart so parallel chip tasks do not edit the same lines.

export const chips025Ru = {
  chipTree: {
    withChips_one: "{{title}}, {{count}} чип",
    withChips_few: "{{title}}, {{count}} чипа",
    withChips_many: "{{title}}, {{count}} чипов",
    withChips_other: "{{title}}, {{count}} чипа",
    queued: "В очереди",
    waitsFor: "Ждёт {{connection}}",
  },
  chipHeader: {
    openParent: "Открыть сессию «{{title}}»",
    stop: "Остановить",
    resume: "Продолжить",
  },
  runErrors: {
    notConnected: "Нет связи с демоном",
    unknownSession: "Сессия не найдена",
    notResumable: "Продолжить можно только остановленную или упавшую сессию",
    worktreeMissing: "Папка worktree пропала: {{path}}",
    shuttingDown: "Демон останавливается",
    stopFailed: "Не удалось остановить ({{code}})",
    resumeFailed: "Не удалось продолжить ({{code}})",
  },
};

// English plurals: _one and _other (en.ts drops the Russian-only suffixes from the type).
export const chips025En = {
  chipTree: {
    withChips_one: "{{title}}, {{count}} chip",
    withChips_other: "{{title}}, {{count}} chips",
    queued: "Queued",
    waitsFor: "Waiting for {{connection}}",
  },
  chipHeader: {
    openParent: "Open session «{{title}}»",
    stop: "Stop",
    resume: "Continue",
  },
  runErrors: {
    notConnected: "No connection to the daemon",
    unknownSession: "Session not found",
    notResumable: "Only a stopped or failed session can continue",
    worktreeMissing: "The worktree folder is gone: {{path}}",
    shuttingDown: "The daemon is shutting down",
    stopFailed: "Could not stop ({{code}})",
    resumeFailed: "Could not continue ({{code}})",
  },
};

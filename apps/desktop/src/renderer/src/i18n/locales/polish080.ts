// Strings of POLISH-080: a chip the user starts by hand from text selected in the transcript (the bar's
// «Запустить чип с контекстом», ⌘↵ in the reply field). Spread into ru.ts and en.ts under a key of its own.

export const polish080Ru = {
  chipStart: {
    /** While the daemon makes the chip (its title comes from the model). */
    pending: "Запускаю чип…",
    errors: {
      chipLimit: "Не больше {{max}} активных чипов: дождитесь, пока один закончит",
      notGitRepo: "Папка {{path}} не в git-репозитории: чипу нужен свой worktree",
      noCommits: "В репозитории ещё нет коммитов: чипу не от чего ответвиться",
      worktreeMissing: "Папка сессии {{path}} пропала",
      nestedChip: "Чип не запускает своих чипов",
      scratchChip: "У сессии без папки нет чипов",
      notConnected: "Нет связи с демоном",
      connectionLost: "Связь с демоном прервалась, чип мог запуститься",
      unsupported: "Демон не умеет запускать чипы вручную, перезапустите его",
      shuttingDown: "Демон останавливается",
      unknownSession: "Сессии больше нет",
      other: "Не удалось запустить чип ({{code}})",
    },
  },
};

export const polish080En = {
  chipStart: {
    pending: "Starting the chip…",
    errors: {
      chipLimit: "At most {{max}} active chips: wait until one finishes",
      notGitRepo: "The folder {{path}} is not in a git repository: a chip needs its own worktree",
      noCommits: "The repository has no commits yet: nothing to branch a chip from",
      worktreeMissing: "The session's folder {{path}} is gone",
      nestedChip: "A chip starts no chips of its own",
      scratchChip: "A session without a folder has no chips",
      notConnected: "No connection to the daemon",
      connectionLost: "The connection to the daemon dropped, the chip may have started",
      unsupported: "The daemon cannot start chips by hand, restart it",
      shuttingDown: "The daemon is stopping",
      unknownSession: "The session is gone",
      other: "Could not start the chip ({{code}})",
    },
  },
};

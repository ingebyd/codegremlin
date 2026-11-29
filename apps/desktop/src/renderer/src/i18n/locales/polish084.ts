// Strings of POLISH-084: a reply to selected text that the daemon refused comes back to its field with the
// text the user typed and why. Spread into ru.ts and en.ts under a key of its own.

export const polish084Ru = {
  replyError: {
    scratchFailed: "Папку сессии {{path}} подменили: ответ не отправлен",
    worktreeMissing: "Папка сессии {{path}} пропала: ответ не отправлен",
    unknownSession: "Сессии больше нет: ответ не отправлен",
    shuttingDown: "Демон останавливается: ответ не отправлен",
    notConnected: "Нет связи с демоном: ответ не отправлен",
    other: "Ответ не отправлен ({{code}})",
  },
};

export const polish084En = {
  replyError: {
    scratchFailed: "The session's folder {{path}} was replaced: the reply was not sent",
    worktreeMissing: "The session's folder {{path}} is gone: the reply was not sent",
    unknownSession: "The session is gone: the reply was not sent",
    shuttingDown: "The daemon is stopping: the reply was not sent",
    notConnected: "No connection to the daemon: the reply was not sent",
    other: "The reply was not sent ({{code}})",
  },
};

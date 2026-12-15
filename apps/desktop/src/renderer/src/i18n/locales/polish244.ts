// Strings of POLISH-244: the «×» on a waiting message that takes it back from the queue, and the short line when the
// daemon could not (the model already read it, or no link). Spread into ru.ts and en.ts under a key of its own.

export const polish244Ru = {
  waitingRemove: {
    /** The button's label and tooltip. */
    remove: "Удалить",
    /** The model took the message first: it stays as sent. */
    taken: "Модель уже прочитала сообщение, удалить его нельзя",
    /** Any other refusal (no link, the session went). */
    failed: "Не удалось удалить сообщение",
    /** Removed, but the daemon could not save the session without it (REL-242). */
    unsaved: "Сообщение удалено, но это не сохранилось на диск: после перезапуска демона оно может вернуться",
  },
};

export const polish244En = {
  waitingRemove: {
    remove: "Remove",
    taken: "The model already read the message, it cannot be removed",
    failed: "Could not remove the message",
    unsaved: "The message is removed, but this was not saved to disk: it may come back after a daemon restart",
  },
};

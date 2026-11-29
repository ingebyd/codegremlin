// Strings of CHAT-099: the agent's chip proposal (DESIGN-SPEC 5.5 element 04). Spread into ru.ts and en.ts under a
// key of its own.

export const chat099Ru = {
  chipProposal: {
    /** The card's accessible name. */
    label: "Предложение чипа: {{title}}",
    start: "Запустить",
    dismiss: "Не сейчас",
    /** After «Запустить»: a link that opens the chip. */
    started: "Чип запущен: {{title}}",
    /** Started, the chip is not in the list (yet, or this client does not know it). */
    startedPlain: "Чип запущен",
    startedDeleted: "Чип запущен, потом удалён",
    dismissed: "Отклонено",
    errors: {
      gone: "На предложение уже ответили",
      /** The decision holds, but the daemon could not save it to disk. */
      saveFailed: "Решение принято, но не сохранилось на диск",
    },
  },
};

export const chat099En: typeof chat099Ru = {
  chipProposal: {
    label: "Chip proposal: {{title}}",
    start: "Start",
    dismiss: "Not now",
    started: "Chip started: {{title}}",
    startedPlain: "Chip started",
    startedDeleted: "Chip started, later deleted",
    dismissed: "Dismissed",
    errors: {
      gone: "This proposal was already answered",
      saveFailed: "Done, but the decision was not saved to disk",
    },
  },
};

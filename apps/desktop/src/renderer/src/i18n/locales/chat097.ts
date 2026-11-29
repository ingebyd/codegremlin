// Strings of CHAT-097: the agent's question with options (DESIGN-SPEC 5.4). Spread into ru.ts and en.ts under a
// key of its own.

export const chat097Ru = {
  question: {
    /** Accessible name of the card. */
    label: "Вопрос агента",
    /** After the recommended option. */
    recommended: "(рекомендую)",
    /** The last row: the user's own answer. */
    own: "Свой ответ",
    /** Recap of a waiting session in the sidebar. */
    recap: "Ждёт ответа: {{question}}",
    errors: {
      gone: "Вопрос уже снят: ход остановлен или на него ответили",
      invalid: "Такой ответ демон не принял",
      notConnected: "Нет связи с демоном",
      unsupported: "Демон не умеет принимать ответы на вопросы: обновите его",
      failed: "Не удалось ответить ({{code}})",
    },
  },
};

export const chat097En: typeof chat097Ru = {
  question: {
    label: "Agent's question",
    recommended: "(recommended)",
    own: "Your own answer",
    recap: "Waiting for an answer: {{question}}",
    errors: {
      gone: "The question is gone: the turn was stopped or it was answered",
      invalid: "The daemon did not take this answer",
      notConnected: "No connection to the daemon",
      unsupported: "The daemon cannot take answers to questions: update it",
      failed: "Could not answer ({{code}})",
    },
  },
};

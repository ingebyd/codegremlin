// Strings of ROLE-198: the card of the agent's role switch request («Агент предлагает стать Кодером» with the reason and
// Да / Нет), the sidebar line while it waits, the transcript line of the agent's own change «Роль: X (агент: причина)»
// and the pending role's tooltip with the agent's reason. Spread into ru.ts and en.ts under a key of its own.

export const role198Ru = {
  roleSwitch: {
    label: "Агент предлагает сменить роль",
    /** «стать <роль>»: the role in the instrumental case, by id; a role the app does not know gets `offerOther`. */
    offer: "Агент предлагает стать {{role}}",
    offerOther: "Агент предлагает роль «{{role}}»",
    as: {
      companion: "Собеседником",
      coder: "Кодером",
      orchestrator: "Оркестратором",
      reviewer: "Ревьюером",
      pm: "PM",
      designer: "Дизайнером",
    },
    yes: "Да",
    no: "Нет",
    recap: "Ждёт ответа: стать {{role}}",
    recapOther: "Ждёт ответа: роль «{{role}}»",
    strip: "Роль: {{role}} (агент: {{reason}})",
    pending: "Со следующего хода: {{role}} (агент: {{reason}})",
    error: {
      not_connected: "Нет связи с демоном: ответ не отправлен",
      connection_lost: "Связь с демоном прервалась: ответ мог не дойти",
      other: "Ответ не принят ({{code}})",
    },
  },
};

export const role198En: typeof role198Ru = {
  roleSwitch: {
    label: "The agent suggests another role",
    offer: "The agent suggests working as {{role}}",
    offerOther: "The agent suggests the role «{{role}}»",
    as: {
      companion: "Companion",
      coder: "Coder",
      orchestrator: "Orchestrator",
      reviewer: "Reviewer",
      pm: "PM",
      designer: "Designer",
    },
    yes: "Yes",
    no: "No",
    recap: "Waiting for an answer: work as {{role}}",
    recapOther: "Waiting for an answer: role «{{role}}»",
    strip: "Role: {{role}} (agent: {{reason}})",
    pending: "From the next turn: {{role}} (agent: {{reason}})",
    error: {
      not_connected: "No connection to the daemon: the answer was not sent",
      connection_lost: "The connection to the daemon was lost: the answer may not have arrived",
      other: "The answer was not taken ({{code}})",
    },
  },
};

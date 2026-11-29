// Strings of CONN-120: a model loads when it is picked. Spread into ru.ts and en.ts under a key of its own.

export const conn120Ru = {
  modelLoad: {
    /** In the model menu, on the right of a model being loaded. */
    loading: "Загружается…",
    /** The line above the composer while the session's (or the new session's) model loads. */
    line: "{{model}}: загружается…",
    /** The line above the composer after the load failed; the choice stays. */
    failed: "{{model}}: не удалось загрузить. {{reason}}",
    reasons: {
      model_load_failed: "Сервер не загрузил модель",
      model_not_found: "Сервер не знает эту модель",
      connection_auth_failed: "Сервер не принял ключ",
      llm_unreachable: "Сервер не отвечает",
      other: "Ошибка {{code}}",
    },
  },
};

export const conn120En: typeof conn120Ru = {
  modelLoad: {
    loading: "Loading…",
    line: "{{model}}: loading…",
    failed: "{{model}}: could not load. {{reason}}",
    reasons: {
      model_load_failed: "The server did not load the model",
      model_not_found: "The server does not know this model",
      connection_auth_failed: "The server refused the key",
      llm_unreachable: "The server does not answer",
      other: "Error {{code}}",
    },
  },
};

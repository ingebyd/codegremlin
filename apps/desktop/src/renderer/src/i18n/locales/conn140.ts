// Strings of CONN-140: the chat line while the server loads the session's model for a turn. Spread into ru.ts and
// en.ts under a key of its own.

export const conn140Ru = {
  modelWake: {
    /** In place of the reply's caret while the model loads. */
    loading: "Загрузка модели…",
    /** The running time after it. */
    seconds: "{{seconds}} с",
    /** The load failed; the turn still goes to the server. */
    failed: "Не удалось загрузить модель {{model}}: {{reason}}",
  },
};

export const conn140En: typeof conn140Ru = {
  modelWake: {
    loading: "Loading the model…",
    seconds: "{{seconds}} s",
    failed: "Could not load model {{model}}: {{reason}}",
  },
};

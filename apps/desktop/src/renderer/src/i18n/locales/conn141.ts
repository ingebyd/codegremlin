// Strings of CONN-141: the tooltip of the status dot next to a model (under the composer, the new session form).
// Spread into ru.ts and en.ts under a key of its own.

export const conn141Ru = {
  modelDot: {
    /** Green: the model is in the server's memory. */
    loaded: "Модель загружена",
    /** Yellow: the server answers, the model is not in memory. */
    notLoaded: "Модель не загружена, загрузится при первом сообщении",
    /** Yellow, pulsing: the model is loading now. */
    loading: "Модель загружается…",
    /** Red: the server does not answer. */
    offline: "Сервер недоступен",
  },
};

export const conn141En: typeof conn141Ru = {
  modelDot: {
    loaded: "Model loaded",
    notLoaded: "Model not loaded, it loads with the first message",
    loading: "Model loading…",
    offline: "Server unavailable",
  },
};

// Strings of POLISH-083: the quiet line under a finished turn's last reply, «4,2 с · 38 т/с», and its
// tooltip. Spread into ru.ts and en.ts under a key of its own. Numbers come formatted for the language.

export const polish083Ru = {
  turnStats: {
    /** Under a minute. */
    seconds: "{{value}} с",
    /** A minute or more. */
    minutes: "{{minutes}} мин {{seconds}} с",
    speed: "{{value}} т/с",
    /** The token count is the daemon's estimate: the server sent none. */
    estimatedSpeed: "≈{{value}} т/с",
    /** The line's name for a screen reader, before the tooltip's lines. */
    label: "Ход: {{line}}",
    outputTokens: "Токенов вывода: {{count}}",
    outputTokensEstimated: "Токенов вывода: ≈{{count}} (оценка, сервер не прислал счёт)",
    firstToken: "До первого токена: {{time}}",
    requests: "Запросов к модели: {{count}}",
  },
};

export const polish083En = {
  turnStats: {
    seconds: "{{value}} s",
    minutes: "{{minutes}} min {{seconds}} s",
    speed: "{{value}} tok/s",
    estimatedSpeed: "≈{{value}} tok/s",
    label: "Turn: {{line}}",
    outputTokens: "Output tokens: {{count}}",
    outputTokensEstimated: "Output tokens: ≈{{count}} (estimated, the server sent no count)",
    firstToken: "To the first token: {{time}}",
    requests: "Model requests: {{count}}",
  },
};

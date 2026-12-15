// Strings of POLISH-243: the quiet line under a reply the model ended at the reply length limit, its link to the
// model's profile and «Продолжить», which sends `continuePrompt` to the session. `tokens` comes formatted for the
// language, `count` picks the plural form. Spread into ru.ts and en.ts under a key of its own.

export const polish243Ru = {
  lengthCut: {
    line_one: "Ответ упёрся в лимит длины ({{tokens}} токен)",
    line_few: "Ответ упёрся в лимит длины ({{tokens}} токена)",
    line_many: "Ответ упёрся в лимит длины ({{tokens}} токенов)",
    line_other: "Ответ упёрся в лимит длины ({{tokens}} токена)",
    /** The daemon did not know the length. */
    lineNoCount: "Ответ упёрся в лимит длины",
    /** The whole limit went to reasoning: no or almost no visible text. */
    reasoning_one: "Модель потратила весь лимит ответа ({{tokens}} токен) на размышления",
    reasoning_few: "Модель потратила весь лимит ответа ({{tokens}} токена) на размышления",
    reasoning_many: "Модель потратила весь лимит ответа ({{tokens}} токенов) на размышления",
    reasoning_other: "Модель потратила весь лимит ответа ({{tokens}} токена) на размышления",
    reasoningNoCount: "Модель потратила весь лимит ответа на размышления",
    /** Opens the model's profile, where the reply length is set. */
    settings: "Настройки модели",
    continue: "Продолжить",
    /** What «Продолжить» sends to the session. */
    continuePrompt: "продолжай",
    /** In a parent, after a chip's result: its last reply was cut. */
    report: "Ответ чипа обрезан по лимиту длины",
    /** The same for a background subagent (REL-242). */
    reportSubagent: "Ответ субагента обрезан по лимиту длины",
  },
};

export const polish243En = {
  lengthCut: {
    line_one: "The reply hit the length limit ({{tokens}} token)",
    line_other: "The reply hit the length limit ({{tokens}} tokens)",
    lineNoCount: "The reply hit the length limit",
    reasoning_one: "The model spent the whole reply limit ({{tokens}} token) on reasoning",
    reasoning_other: "The model spent the whole reply limit ({{tokens}} tokens) on reasoning",
    reasoningNoCount: "The model spent the whole reply limit on reasoning",
    settings: "Model settings",
    continue: "Continue",
    continuePrompt: "continue",
    report: "The chip's reply was cut at the length limit",
    reportSubagent: "The subagent's reply was cut at the length limit",
  },
};

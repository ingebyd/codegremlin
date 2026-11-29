// Strings of POLISH-088: the reply the daemon stopped because its text repeated itself (`text_loop`). The
// daemon sends how many copies (not shown: always the threshold) and the start of the repeated text; the words are here. Spread into ru.ts
// and en.ts under a key of its own.

export const polish088Ru = {
  textLoop: {
    /** With the start of the repeated text. */
    sample: "Модель зациклилась, ответ остановлен. Повторялось: «{{sample}}»",
    /** Without it (the daemon sent none). */
    plain: "Модель зациклилась, ответ остановлен",
  },
};

export const polish088En = {
  textLoop: {
    sample: "The model got stuck in a loop, the reply was stopped. It kept repeating: “{{sample}}”",
    plain: "The model got stuck in a loop, the reply was stopped",
  },
};

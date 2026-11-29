// Strings of COMPACT-063: a tool result the model got cut because its step did not fit the model's window
// (the daemon sends the numbers, the words are here). Spread into ru.ts and en.ts under a key of its own.

export const compact063Ru = {
  toolResultCut: {
    /** On the row of the call, after its result summary. */
    badge: "модели ушло не всё",
    /** Above the output when the row opens. */
    note: "Результаты этого шага не поместились в окно модели ({{window}} токенов). Модель получила начало и конец, середину убрали (строк: {{lines}}, символов: {{chars}} из {{total}}). Ниже полный результат",
    noteImages_one: "Модель не получила {{count}} картинку из результата",
    noteImages_few: "Модель не получила {{count}} картинки из результата",
    noteImages_many: "Модель не получила {{count}} картинок из результата",
    noteImages_other: "Модель не получила {{count}} картинки из результата",
  },
};

export const compact063En = {
  toolResultCut: {
    badge: "model got part of it",
    note: "The results of this step did not fit in the model's window ({{window}} tokens). The model got the beginning and the end; the middle was cut (lines: {{lines}}, characters: {{chars}} of {{total}}). The full result is below",
    noteImages_one: "The model did not get {{count}} image of the result",
    noteImages_other: "The model did not get {{count}} images of the result",
  },
};

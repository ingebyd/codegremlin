// Strings of POLISH-175: the chat line while the model writes a tool call, in place of the call's card. Spread into
// ru.ts and en.ts under a key of its own.

export const polish175Ru = {
  toolProgress: {
    /** The call writes a file: its name. */
    writing: "Пишет {{file}}…",
    /** No file named yet: the tool. */
    preparing: "Готовит вызов {{tool}}…",
    /** Not even the tool is known yet. */
    preparingAny: "Готовит вызов инструмента…",
  },
};

export const polish175En: typeof polish175Ru = {
  toolProgress: {
    writing: "Writing {{file}}…",
    preparing: "Preparing the {{tool}} call…",
    preparingAny: "Preparing a tool call…",
  },
};

// Strings of TALK-120: the source of a message between sessions in the transcript. Spread into ru.ts and en.ts
// under a key of its own.

export const talk120Ru = {
  talkSource: {
    parent: "От родителя «{{title}}»",
    chip: "От чипа «{{title}}»",
    /** How a chip's turn ended, after its source. */
    status: {
      done: "завершён",
      stopped: "остановлен",
      error: "упал",
      deleted: "удалён",
    },
  },
};

export const talk120En: typeof talk120Ru = {
  talkSource: {
    parent: "From parent “{{title}}”",
    chip: "From chip “{{title}}”",
    status: {
      done: "finished",
      stopped: "was stopped",
      error: "failed",
      deleted: "was deleted",
    },
  },
};

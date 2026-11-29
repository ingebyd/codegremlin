// Strings of TALK-122: a chip's progress notes to its parent (`notify_parent`). Spread into ru.ts and en.ts under
// a key of its own.

export const talk122Ru = {
  talkNote: {
    /** In the parent's transcript, after the chip's source. */
    says: "Чип сообщает: {{text}}",
    /** Under the chip's title in the parent's chips table: its latest note. */
    latest: "Сообщил: {{text}}",
  },
};

export const talk122En: typeof talk122Ru = {
  talkNote: {
    says: "The chip says: {{text}}",
    latest: "Latest note: {{text}}",
  },
};

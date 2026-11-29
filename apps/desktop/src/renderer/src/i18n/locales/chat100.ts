// Strings of CHAT-100: the end-of-turn summary (DESIGN-SPEC 5.5 element 02). Spread into ru.ts and en.ts under a key
// of its own.

export const chat100Ru = {
  turnSummary: {
    /** The block's accessible name. */
    label: "Итог хода",
    /** Before what the agent did not check. */
    unverified: "Не проверено:",
    /** An option of a decision that was sent, for screen readers. */
    chosen: "выбрано",
  },
};

export const chat100En: typeof chat100Ru = {
  turnSummary: {
    label: "Turn summary",
    unverified: "Not verified:",
    chosen: "chosen",
  },
};

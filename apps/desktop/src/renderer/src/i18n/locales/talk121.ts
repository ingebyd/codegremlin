// Strings of TALK-121: a chip's question to its parent (`ask_parent`). Spread into ru.ts and en.ts under a key
// of its own.

export const talk121Ru = {
  talkQuestion: {
    /** Accessible name of the chip's question card. */
    label: "Вопрос родителю",
    /** Over the question in the chip's card while it waits. */
    toParent: "Вопрос родителю: ответит родитель, или ответьте здесь",
    answeredBy: {
      parent: "Вопрос родителю: ответил родитель",
      user: "Вопрос родителю: ответили вы",
    },
    /** In the parent's transcript, after the chip's source. */
    asks: "Чип спрашивает: {{question}}",
    /** Recap of a chip waiting for its parent in the sidebar. */
    recap: "Ждёт родителя: {{question}}",
  },
};

export const talk121En: typeof talk121Ru = {
  talkQuestion: {
    label: "Question to the parent",
    toParent: "Question to the parent: the parent answers, or answer here",
    answeredBy: {
      parent: "Question to the parent: the parent answered",
      user: "Question to the parent: you answered",
    },
    asks: "The chip asks: {{question}}",
    recap: "Waiting for the parent: {{question}}",
  },
};

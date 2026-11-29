// Strings of CHAT-098: the agent's plan (DESIGN-SPEC 5.5 element 01). Spread into ru.ts and en.ts under a key of
// its own.

export const chat098Ru = {
  plan: {
    /** Head of the card and its accessible name. */
    title: "План",
    /** Right of the head: done steps of all. */
    progress: "{{done}} из {{total}}",
    /** The collapsed line of a finished turn's plan. */
    collapsed: "План: {{done}} из {{total}}",
    /** A step's status, for screen readers. */
    status: {
      pending: "ожидает",
      in_progress: "идёт",
      done: "сделан",
    },
  },
};

export const chat098En: typeof chat098Ru = {
  plan: {
    title: "Plan",
    progress: "{{done}} of {{total}}",
    collapsed: "Plan: {{done}} of {{total}}",
    status: {
      pending: "pending",
      in_progress: "in progress",
      done: "done",
    },
  },
};

// Strings of CHAT-096: the small pieces of the design (DESIGN-SPEC 3.4, 4, 5.6, 9.2). Spread into ru.ts
// and en.ts under a key of its own.

export const chat096Ru = {
  chat096: {
    /** Session menu (3.4): copies the session's branch; inactive for a session without one. */
    copyBranch: "Копировать ветку",
    /** Mono note on the right of the chat header of a worktree session (4). */
    worktree: "worktree",
    /** Model server block (9.2): opens the «Подключения» settings section. */
    connections: "Подключения",
    /** Turn error block (5.6): sends the last user message again. */
    retryTurn: "Повторить ход",
    /** Composer placeholder after a turn error (5.6). */
    placeholderAfterError: "Ответить агенту, как поступить",
  },
};

export const chat096En: typeof chat096Ru = {
  chat096: {
    copyBranch: "Copy branch",
    worktree: "worktree",
    connections: "Connections",
    retryTurn: "Retry turn",
    placeholderAfterError: "Tell the agent how to go on",
  },
};

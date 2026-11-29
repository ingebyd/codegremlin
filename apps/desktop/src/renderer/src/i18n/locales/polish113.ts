// Strings of POLISH-113: the sidebar's «Чат / Проекты» switch, the chat list and the new chat screen.
// Spread into ru.ts and en.ts under a key of its own.

export const polish113Ru = {
  chatMode: {
    /** The switch in the sidebar's title bar: names and hover tips of its two buttons. */
    switchLabel: "Что показывать в сайдбаре",
    chat: "Чат",
    chatTip: "Чат: разговоры без проекта",
    projects: "Проекты",
    projectsTip: "Проекты: сессии в папках",
    newChat: "Новый чат",
    newChatTitle: "Новый чат",
    emptyTitle: "Чатов пока нет",
    emptyHint: "Начните новый чат",
    emptyChat: "О чём поговорим?",
    placeholder: "Напишите сообщение",
    /** Under the composer when the daemon is too old for chats. */
    unsupported: "Демон не умеет чаты: перезапустите его",
    /** The chat header's pill, in place of the branch. */
    pill: "Чат",
  },
};

export const polish113En: typeof polish113Ru = {
  chatMode: {
    switchLabel: "What the sidebar shows",
    chat: "Chat",
    chatTip: "Chat: conversations without a project",
    projects: "Projects",
    projectsTip: "Projects: sessions in folders",
    newChat: "New chat",
    newChatTitle: "New chat",
    emptyTitle: "No chats yet",
    emptyHint: "Start a new chat",
    emptyChat: "What shall we talk about?",
    placeholder: "Write a message",
    unsupported: "The daemon has no chats: restart it",
    pill: "Chat",
  },
};

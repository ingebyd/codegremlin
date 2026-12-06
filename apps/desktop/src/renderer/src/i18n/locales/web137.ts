// Strings of WEB-137 (the shield of POLISH-184): web data in a session's context (the taint stays until a compaction removes it, and comes with
// a message from a chip or the parent). Spread into ru.ts and en.ts under keys of their own.

export const web137Ru = {
  webTaint: {
    /** The shield next to the permission mode while the session has web data in its context (POLISH-184). */
    label: "Веб-данные в контексте",
    search: "поиск «{{query}}»",
    more: "ещё {{count}}",
    /** Its tooltip, a line each. */
    read: "Модель читала текст из интернета: {{list}}",
    why: "Поэтому команды, правка файлов и другие опасные действия спросят разрешения",
    whyBypass: "В Bypass действия не спрашивают разрешения, хотя этот текст мог подтолкнуть к ним агента",
    until: "Пометка снимется, когда сжатие контекста уберёт этот текст из истории",
  },
  permissionWeb137: {
    /** Under a card's row: the session or another one read the web; its text is in the context. */
    taintedFetch: "В контексте есть текст страницы {{domain}}: он мог подтолкнуть агента к этому действию",
    taintedSearch: "В контексте есть результаты поиска «{{query}}»: их текст мог подтолкнуть агента к этому действию",
    chipFetch: "Чип «{{title}}» прочитал страницу {{domain}}: её текст мог подтолкнуть агента к этому действию",
    chipSearch: "Чип «{{title}}» получил результаты поиска «{{query}}»: их текст мог подтолкнуть агента к этому действию",
    parentFetch: "Родительская сессия «{{title}}» прочитала страницу {{domain}}: её текст мог подтолкнуть агента к этому действию",
    parentSearch: "Родительская сессия «{{title}}» получила результаты поиска «{{query}}»: их текст мог подтолкнуть агента к этому действию",
    /** The short reason in the dangerous card's title. */
    reasonChipFetch: "чип прочитал {{domain}}",
    reasonParentFetch: "родитель прочитал {{domain}}",
  },
};

export const web137En: typeof web137Ru = {
  webTaint: {
    label: "Web data in context",
    search: "search «{{query}}»",
    more: "{{count}} more",
    read: "The model read text from the web: {{list}}",
    why: "So commands, file changes and other risky actions will ask for permission",
    whyBypass: "In Bypass actions do not ask for permission, though that text may steer the agent to them",
    until: "The mark goes when a context compaction removes that text from the history",
  },
  permissionWeb137: {
    taintedFetch: "The context holds a page from {{domain}}: its text may have led the agent to this action",
    taintedSearch: "The context holds search results for «{{query}}»: their text may have led the agent to this action",
    chipFetch: "Chip «{{title}}» read a page from {{domain}}: its text may have led the agent to this action",
    chipSearch: "Chip «{{title}}» got search results for «{{query}}»: their text may have led the agent to this action",
    parentFetch: "Parent session «{{title}}» read a page from {{domain}}: its text may have led the agent to this action",
    parentSearch: "Parent session «{{title}}» got search results for «{{query}}»: their text may have led the agent to this action",
    reasonChipFetch: "a chip read {{domain}}",
    reasonParentFetch: "the parent read {{domain}}",
  },
};

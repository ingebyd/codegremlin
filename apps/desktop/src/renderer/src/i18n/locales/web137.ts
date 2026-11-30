// Strings of WEB-137: web data in a session's context (the taint stays until a compaction removes it, and comes with
// a message from a chip or the parent). Spread into ru.ts and en.ts under keys of their own.

export const web137Ru = {
  webTaint: {
    /** The quiet line above the composer while the session has web data in its context. */
    line: "Веб-данные в контексте: опасные действия спрашивают",
    lineBypass: "Веб-данные в контексте: в Bypass действия не спрашивают",
    search: "поиск «{{query}}»",
    more: "ещё {{count}}",
    hint: "В контексте сессии есть текст из интернета: {{list}}. Пока он там, команды, правки файлов, задачи и запись в память спрашивают разрешение. Пометка снимается, когда сжатие контекста уберёт этот текст",
    hintBypass: "В контексте сессии есть текст из интернета: {{list}}. В режиме Bypass агент выполняет действия без разрешения, и этот текст мог подтолкнуть его к ним. В Авто и Запросе опасные действия спрашивали бы",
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
    line: "Web data in context: risky actions ask",
    lineBypass: "Web data in context: Bypass asks nothing",
    search: "search «{{query}}»",
    more: "{{count}} more",
    hint: "The session's context holds text from the web: {{list}}. While it is there, commands, file changes, tasks and memory writes ask for permission. The mark goes when a context compaction removes that text",
    hintBypass: "The session's context holds text from the web: {{list}}. In Bypass the agent acts without permission, and that text may steer it. In Auto and Ask risky actions would ask",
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

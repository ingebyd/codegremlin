// Strings of MCP-184: the MCP servers of one session, turned on and off in the row under the composer. Spread into ru.ts
// and en.ts under a key of its own (a spread replaces a whole top-level key).

export const mcp184Ru = {
  mcpSession: {
    /** The button: every server on. */
    button: "MCP",
    /** The button: some off. */
    buttonSome: "MCP {{on}}/{{all}}",
    label: "MCP-серверы сессии: включено {{on}} из {{all}}",
    /** The field of the new session form. */
    field: "MCP-серверы",
    title: "Какие MCP-серверы получит модель. Меньше серверов: меньше инструментов в запросе, это важно для маленьких моделей",
    global: "Глобальный",
    folder: "Из папки (.mcp.json)",
    connector: "Коннектор",
    /** An open session: the change waits for the next message. */
    nextTurn: "Изменение действует со следующего сообщения",
    /** `save_failed`: the daemon holds the change in memory. */
    notSaved: "Не удалось сохранить MCP-серверы сессии: выбор действует, пока демон не перезапустится. Выберите ещё раз, чтобы повторить",
    failed: "Не удалось изменить MCP-серверы сессии. Выберите ещё раз, чтобы повторить",
  },
};

export const mcp184En: typeof mcp184Ru = {
  mcpSession: {
    button: "MCP",
    buttonSome: "MCP {{on}}/{{all}}",
    label: "Session MCP servers: {{on}} of {{all}} on",
    field: "MCP servers",
    title: "Which MCP servers the model gets. Fewer servers mean fewer tools in each request, which matters for small models",
    global: "Global",
    folder: "From the folder (.mcp.json)",
    connector: "Connector",
    nextTurn: "The change applies from the next message",
    notSaved: "Could not save the session's MCP servers: the choice holds until the daemon restarts. Pick again to retry",
    failed: "Could not change the session's MCP servers. Pick again to retry",
  },
};

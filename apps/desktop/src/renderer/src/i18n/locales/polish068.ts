// Strings of POLISH-068: the turn the daemon stopped because the model made the same tool call again and
// again (`tool_loop`, MCP-056). The daemon sends the tool and the count (and for a direct MCP call its
// server and its own name); the words are here. Spread into ru.ts and en.ts under a key of its own.

export const polish068Ru = {
  toolLoop: {
    /** Any tool by its name. */
    tool_one: "Ход остановлен: модель {{count}} раз подряд вызвала «{{tool}}» с теми же данными",
    tool_few: "Ход остановлен: модель {{count}} раза подряд вызвала «{{tool}}» с теми же данными",
    tool_many: "Ход остановлен: модель {{count}} раз подряд вызвала «{{tool}}» с теми же данными",
    tool_other: "Ход остановлен: модель {{count}} раза подряд вызвала «{{tool}}» с теми же данными",
    /** A direct MCP call: its server and its own name instead of `mcp__server__tool`. */
    mcp_one: "Ход остановлен: модель {{count}} раз подряд вызвала «{{mcpTool}}» из MCP-сервера «{{server}}» с теми же данными",
    mcp_few: "Ход остановлен: модель {{count}} раза подряд вызвала «{{mcpTool}}» из MCP-сервера «{{server}}» с теми же данными",
    mcp_many: "Ход остановлен: модель {{count}} раз подряд вызвала «{{mcpTool}}» из MCP-сервера «{{server}}» с теми же данными",
    mcp_other: "Ход остановлен: модель {{count}} раза подряд вызвала «{{mcpTool}}» из MCP-сервера «{{server}}» с теми же данными",
    /** `script` (Code Mode): the same code again. */
    script_one: "Ход остановлен: модель {{count}} раз подряд запустила один и тот же скрипт",
    script_few: "Ход остановлен: модель {{count}} раза подряд запустила один и тот же скрипт",
    script_many: "Ход остановлен: модель {{count}} раз подряд запустила один и тот же скрипт",
    script_other: "Ход остановлен: модель {{count}} раза подряд запустила один и тот же скрипт",
    /** Replies cut by the length limit in the middle of a tool call. */
    cut_one: "Ход остановлен: {{count}} ответ подряд не поместился в лимит длины, вызов инструмента обрывался",
    cut_few: "Ход остановлен: {{count}} ответа подряд не поместились в лимит длины, вызов инструмента обрывался",
    cut_many: "Ход остановлен: {{count}} ответов подряд не поместились в лимит длины, вызов инструмента обрывался",
    cut_other: "Ход остановлен: {{count}} ответа подряд не поместились в лимит длины, вызов инструмента обрывался",
  },
};

export const polish068En = {
  toolLoop: {
    tool_one: "Turn stopped: the model called “{{tool}}” {{count}} time in a row with the same input",
    tool_other: "Turn stopped: the model called “{{tool}}” {{count}} times in a row with the same input",
    mcp_one: "Turn stopped: the model called “{{mcpTool}}” of the MCP server “{{server}}” {{count}} time in a row with the same input",
    mcp_other: "Turn stopped: the model called “{{mcpTool}}” of the MCP server “{{server}}” {{count}} times in a row with the same input",
    script_one: "Turn stopped: the model ran the same script {{count}} time in a row",
    script_other: "Turn stopped: the model ran the same script {{count}} times in a row",
    cut_one: "Turn stopped: {{count}} reply in a row hit the length limit in the middle of a tool call",
    cut_other: "Turn stopped: {{count}} replies in a row hit the length limit in the middle of a tool call",
  },
};

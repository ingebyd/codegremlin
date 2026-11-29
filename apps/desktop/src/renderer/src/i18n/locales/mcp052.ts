// Strings of MCP-052: MCP calls and `script` blocks in the transcript, MCP permission cards. Spread into
// ru.ts and en.ts; kept apart so parallel M5 tasks (MCP-051) do not edit the same lines.

export const mcp052Ru = {
  mcpCall: {
    /** Name of an MCP call for screen readers: «MCP github: create_issue». */
    label: "MCP {{server}}: {{tool}}",
    /** `mcp_search` result: how many tools matched. */
    found_one: "{{count}} инструмент",
    found_few: "{{count}} инструмента",
    found_many: "{{count}} инструментов",
    found_other: "{{count}} инструмента",
    notFound: "ничего не найдено",
  },
  script: {
    /** Result of a finished script: the calls it made. */
    calls_one: "{{count}} вызов",
    calls_few: "{{count}} вызова",
    calls_many: "{{count}} вызовов",
    calls_other: "{{count}} вызова",
    noCalls: "без вызовов",
    /** Region label of the list of its calls. */
    callsLabel: "Вызовы скрипта",
    /** A call that is waiting for the user's answer on the card under it. */
    waiting: "ждёт ответа",
    error: "ошибка",
  },
  permissionMcp: {
    /** Hint of «Всегда» on an MCP card. */
    alwaysRule: "инструмент {{tool}} сервера {{server}}",
  },
};

export const mcp052En = {
  mcpCall: {
    label: "MCP {{server}}: {{tool}}",
    found_one: "{{count}} tool",
    found_other: "{{count}} tools",
    notFound: "nothing found",
  },
  script: {
    calls_one: "{{count}} call",
    calls_other: "{{count}} calls",
    noCalls: "no calls",
    callsLabel: "Calls of the script",
    waiting: "waiting for you",
    error: "error",
  },
  permissionMcp: {
    alwaysRule: "the {{tool}} tool of {{server}}",
  },
};

// Strings of MCP-181: who gets a server from the settings (global, or the projects picked). Spread into ru.ts and en.ts
// under a key of its own (a spread replaces a whole top-level key).

export const mcp181Ru = {
  mcpAccess: {
    /** The label next to a global server's name. */
    global: "Глобальный",
    /** The label next to a server limited to projects. */
    projects_one: "{{count}} проект",
    projects_few: "{{count}} проекта",
    projects_many: "{{count}} проектов",
    projects_other: "{{count}} проекта",
    /** The row of the form and of a connector's card. */
    row: "Доступ",
    rowHint: "Глобальный сервер есть во всех сессиях. Выключите, чтобы оставить его только проектам из списка (и их worktree и чипам); чаты и сессии без папки получают только глобальные",
    globalSwitch: "Глобальный",
    projectsLabel: "Проекты",
    /** The multi-select with nothing chosen yet. */
    choose: "Выберите проекты",
    pickFolder: "Выбрать папку…",
    /** Off with no project chosen. */
    required: "Выберите хотя бы один проект или включите «Глобальный»",
    /** The daemon refused the list (`mcp_server_invalid`, field `projects`). */
    invalid: "Проверьте список проектов: нужны полные пути папок",
    /** A daemon before protocol 44: the limit was not sent (the server would be global). */
    unsupported: "Демон старой версии не умеет ограничивать сервер проектами: обновите его",
    /** Under «Доступ» of a connector. */
    connectorHint: "Глобальный {{name}} есть во всех сессиях; ограниченный только в сессиях выбранных проектов",
  },
};

export const mcp181En = {
  mcpAccess: {
    global: "Global",
    projects_one: "{{count}} project",
    projects_other: "{{count}} projects",
    row: "Access",
    rowHint: "A global server is in every session. Turn it off to keep it to the projects in the list (and their worktrees and chips); chats and sessions without a folder get global servers only",
    globalSwitch: "Global",
    projectsLabel: "Projects",
    choose: "Choose projects",
    pickFolder: "Choose folder…",
    required: "Choose at least one project or turn on «Global»",
    invalid: "Check the project list: full folder paths are needed",
    unsupported: "The daemon is outdated and cannot limit a server to projects: update it",
    connectorHint: "A global {{name}} is in every session; a limited one only in sessions of the chosen projects",
  },
};

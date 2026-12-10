// Strings of CONN-038: permission cards in the transcript (DESIGN-SPEC 5.3), the permission mode menu
// (7.4), the recap of a session waiting for an answer and the errors of answers and mode changes.
// Spread into ru.ts and en.ts; kept apart so parallel M4 tasks do not edit the same lines.

export const permissionsRu = {
  permission: {
    /** Normal card (amber row). */
    deny: "Запретить",
    always: "Всегда",
    /** Hint of «Всегда»: the rules it adds to the project (all its sessions and chips). */
    alwaysHint: "Без вопросов во всех сессиях проекта: {{rules}}",
    /** A chat's «Всегда» (POLISH-222): a rule of that chat only. */
    alwaysHintChat: "Без вопросов в этом чате: {{rules}}",
    alwaysRule: {
      command: "команды «{{prefix}} …»",
      edit: "все правки в worktree",
      editChat: "все правки файлов",
      tool: "инструмент {{tool}}",
    },
    allow: "Разрешить",
    /** A command with a hidden part (more lines, a cut tail): opens it under the row. */
    expand: "Показать команду целиком",
    collapse: "Свернуть команду",
    moreLines_one: "+{{count}} строка",
    moreLines_few: "+{{count}} строки",
    moreLines_many: "+{{count}} строк",
    moreLines_other: "+{{count}} строки",
    /** Dangerous card (red block). */
    dangerTitle: "Опасная команда",
    dangerTitleAction: "Опасное действие",
    allowOnce: "Разрешить один раз",
    /** Region label for screen readers: «Запрос разрешения: bash». */
    label: "Запрос разрешения: {{tool}}",
    /** Short reasons, mono, on the right of the dangerous card's title. */
    reason: {
      outside_worktree: "вне worktree",
      git_metadata: "служебные файлы .git",
      denylist: "denylist: {{pattern}}",
      ask_mode: "режим Запрос",
      unknown_command: "нет в allowlist",
      dynamic_command: "не проверить заранее",
      unknown_tool: "неизвестный инструмент",
      mcp_tool: "инструмент MCP",
      mcp_not_read_only: "не только чтение",
      web_url_unknown: "адрес не из поиска",
      web_local_address: "локальный адрес",
      web_scheme: "не http(s)",
      web_port: "нестандартный порт",
      web_tainted: "в контексте веб-данные",
      browser_input: "ввод на странице",
      web_unresolved: "адрес не проверен",
      role_limit: "ограничение роли",
      chat_change: "изменение из чата",
      sensitive_path: "защищённое место",
      hard_link: "жёсткая ссылка",
    },
    /** What happens if it is allowed, under the command of the dangerous card. */
    consequence: {
      denylist: "Команда из списка опасных: её последствия может быть не отменить",
      outside_worktree: "Затронет {{path}} вне worktree сессии, а не её ветку",
      outside_worktree_read: "Агент прочитает {{path}} вне worktree сессии",
      git_metadata: "Меняет {{path}}: от этих файлов зависит, что выполнят следующие команды git",
      sensitive_path: "Затронет {{path}}: здесь ключи, пароли или данные Code Gremlin",
      sensitive_path_read: "Агент прочитает {{path}}: здесь ключи, пароли или данные Code Gremlin",
      hard_link: "Затронет {{path}}: у файла есть другое имя, оно может быть в защищённом месте",
      hard_link_read: "Агент прочитает {{path}}: у файла есть другое имя, оно может быть в защищённом месте",
    },
    /** Recap of a waiting session in the sidebar (screen 1). */
    recap: "Ждёт разрешения: {{subject}}",
    errors: {
      gone: "Запрос уже снят: ход остановлен или на него ответили",
      alwaysNotOffered: "«Всегда» для этого вызова недоступно",
      configWriteFailed: "Правило не сохранилось в {{path}}: оно действует до перезапуска демона",
      notConnected: "Нет связи с демоном",
      modeFollowsParent: "Режим чипа как у родителя: меняйте его в родительской сессии",
      modeSaveFailed: "Режим не сохранился: он действует до перезапуска демона",
      replyFailed: "Не удалось ответить на запрос ({{code}})",
      modeFailed: "Не удалось сменить режим ({{code}})",
    },
  },
  modeMenu: {
    /** Accessible name of the dropdown button. */
    label: "Режим разрешений: {{mode}}",
    /** A chip follows its parent's mode (8.4). */
    inherited: "Режим как у родителя",
    /** A daemon without modes (POLISH-065) runs every session in Bypass. */
    unsupported: "Демон не знает режимов: всё без вопросов",
  },
};

export const permissionsEn = {
  permission: {
    deny: "Deny",
    always: "Always",
    alwaysHint: "Without asking in every session of the project: {{rules}}",
    alwaysHintChat: "Without asking in this chat: {{rules}}",
    alwaysRule: {
      command: "commands «{{prefix}} …»",
      edit: "all edits in the worktree",
      editChat: "all file edits",
      tool: "the {{tool}} tool",
    },
    allow: "Allow",
    expand: "Show the whole command",
    collapse: "Collapse the command",
    moreLines_one: "+{{count}} line",
    moreLines_other: "+{{count}} lines",
    dangerTitle: "Dangerous command",
    dangerTitleAction: "Dangerous action",
    allowOnce: "Allow once",
    label: "Permission request: {{tool}}",
    reason: {
      outside_worktree: "outside the worktree",
      git_metadata: ".git internals",
      denylist: "denylist: {{pattern}}",
      ask_mode: "Ask mode",
      unknown_command: "not in the allowlist",
      dynamic_command: "cannot be checked ahead",
      unknown_tool: "unknown tool",
      mcp_tool: "MCP tool",
      mcp_not_read_only: "not read-only",
      web_url_unknown: "URL not from search",
      web_local_address: "local address",
      web_scheme: "not http(s)",
      web_port: "unusual port",
      web_tainted: "web data in the context",
      browser_input: "input on a page",
      web_unresolved: "address not checked",
      role_limit: "role limit",
      chat_change: "a change from a chat",
      sensitive_path: "protected place",
      hard_link: "hard link",
    },
    consequence: {
      denylist: "A command from the dangerous list: its effect may not be undoable",
      outside_worktree: "Touches {{path}} outside the session's worktree, not its branch",
      outside_worktree_read: "The agent will read {{path}} outside the session's worktree",
      git_metadata: "Changes {{path}}: these files decide what later git commands run",
      sensitive_path: "Touches {{path}}: keys, passwords or Code Gremlin's data are here",
      sensitive_path_read: "The agent will read {{path}}: keys, passwords or Code Gremlin's data are here",
      hard_link: "Touches {{path}}: the file has another name, which may be in a protected place",
      hard_link_read: "The agent will read {{path}}: the file has another name, which may be in a protected place",
    },
    recap: "Waiting for permission: {{subject}}",
    errors: {
      gone: "The request is gone: the turn stopped or it was answered",
      alwaysNotOffered: "«Always» is not available for this call",
      configWriteFailed: "The rule was not saved to {{path}}: it holds until the daemon restarts",
      notConnected: "No connection to the daemon",
      modeFollowsParent: "A chip follows its parent's mode: change it in the parent session",
      modeSaveFailed: "The mode was not saved: it holds until the daemon restarts",
      replyFailed: "Could not answer the request ({{code}})",
      modeFailed: "Could not change the mode ({{code}})",
    },
  },
  modeMenu: {
    label: "Permission mode: {{mode}}",
    inherited: "Mode follows the parent",
    unsupported: "The daemon has no modes: nothing is asked",
  },
};

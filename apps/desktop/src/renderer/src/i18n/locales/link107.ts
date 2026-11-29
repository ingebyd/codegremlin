// Strings of LINK-107: GitHub's sign-in by a code (the device flow) on its card in «Коннекторы». Spread into ru.ts
// and en.ts as one block, apart from other tasks' strings.

export const link107Ru = {
  connectorDevice: {
    waiting: "ждём ввода кода",
    hint: "Код скопирован, страница {{name}} открыта в браузере: вставьте код и разрешите доступ",
    hintNotCopied: "Страница {{name}} открыта в браузере. Скопируйте код кнопкой, вставьте его там и разрешите доступ",
    codeLabel: "Код для входа в {{name}}",
    copy: "Скопировать код",
    copied: "Скопировано",
    copyFailed: "Не удалось скопировать: выделите код и скопируйте вручную",
    open: "Открыть {{name}}",
    expires: "Код действует до {{time}}",
    unfinishedHint: "Вход в {{name}} не завершён. Подключите снова, чтобы получить новый код, или отмените подключение",
    disconnect: "Code Gremlin удалит свои токены {{name}} и уберёт коннектор. Доступ приложения в {{name}} при этом остаётся, отозвать его можно самому:",
    revoke: "приложения с доступом в {{name}}",
    errors: {
      mcp_oauth_timeout: "Код устарел: подключите снова, чтобы получить новый",
      mcp_oauth_denied: "Доступ не разрешён на странице {{name}}",
    },
  },
};

export const link107En: typeof link107Ru = {
  connectorDevice: {
    waiting: "waiting for the code",
    hint: "The code is copied and the {{name}} page is open in the browser: paste the code and allow access",
    hintNotCopied: "The {{name}} page is open in the browser. Copy the code with the button, paste it there and allow access",
    codeLabel: "Code to sign in to {{name}}",
    copy: "Copy code",
    copied: "Copied",
    copyFailed: "Could not copy: select the code and copy it by hand",
    open: "Open {{name}}",
    expires: "The code is good until {{time}}",
    unfinishedHint: "The sign-in to {{name}} is not finished. Connect again for a new code, or cancel the connection",
    disconnect: "Code Gremlin deletes its {{name}} tokens and removes the connector. The app's access in {{name}} stays; revoke it yourself:",
    revoke: "apps with access in {{name}}",
    errors: {
      mcp_oauth_timeout: "The code expired: connect again for a new one",
      mcp_oauth_denied: "Access was refused on the {{name}} page",
    },
  },
};

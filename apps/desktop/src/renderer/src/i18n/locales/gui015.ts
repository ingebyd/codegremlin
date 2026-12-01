// Strings of GUI-015: the «Нет связи с демоном» strip and its footer row (DESIGN-SPEC 9.3), the model
// server block (9.2) and the right panel (8, 8.1). Spread into ru.ts and en.ts.

export const gui015Ru = {
  connection: {
    title: "Нет связи с демоном",
    retryIn: "повтор через {{seconds}} с",
    restart: "Перезапустить демон",
    retry: "Повторить",
    footer: "демон не отвечает",
  },
  modelDown: {
    title: "{{connection}} не отвечает",
    server: "Сервер модели",
    retry: "Повторить",
  },
  rightPanel: {
    toggle: "Правая панель",
    resize: "Ширина правой панели",
    // BRW-160: the name of the row of icon tabs for a screen reader.
    tabsLabel: "Вкладки правой панели",
    tabs: {
      env: "Среда",
    },
    blocks: {
      env: "Среда",
    },
    env: {
      computer: "Этот компьютер",
      worktree: "worktree",
    },
  },
};

export const gui015En: typeof gui015Ru = {
  connection: {
    title: "No connection to the daemon",
    retryIn: "retry in {{seconds}} s",
    restart: "Restart daemon",
    retry: "Retry",
    footer: "daemon not responding",
  },
  modelDown: {
    title: "{{connection}} does not respond",
    server: "The model server",
    retry: "Retry",
  },
  rightPanel: {
    toggle: "Right panel",
    resize: "Right panel width",
    tabsLabel: "Right panel tabs",
    tabs: {
      env: "Environment",
    },
    blocks: {
      env: "Environment",
    },
    env: {
      computer: "This computer",
      worktree: "worktree",
    },
  },
};

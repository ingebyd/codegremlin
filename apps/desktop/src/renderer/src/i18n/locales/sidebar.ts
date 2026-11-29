// Strings of the sidebar, the session menu, the delete dialog and the chat header (GUI-012).
// Spread into ru.ts and en.ts; kept apart so parallel feature tasks do not edit the same lines.

export const sidebarRu = {
  sidebar: {
    newSession: "Новая сессия",
    settings: "Настройки",
    archive: "Архив",
    toggle: "Скрыть сайдбар",
    pin: "Закрепить сайдбар",
    search: "Поиск",
    emptyTitle: "Проектов пока нет",
    emptyHint: "Они появятся после первой сессии",
    sessionActions: "Действия с сессией «{{title}}»",
    renameField: "Название сессии",
    renameHint: "{{enter}} сохранить · {{esc}} отмена",
    /** The group of the sessions without a folder (POLISH-078). */
    noFolder: "Без папки",
  },
  sessionMenu: {
    rename: "Переименовать",
    reveal: "Показать в Finder",
    delete: "Удалить…",
  },
  deleteSession: {
    title: "Удалить сессию «{{title}}»?",
    body: "Транскрипт удалится без возможности вернуть",
    cancel: "Отмена",
    confirm: "Удалить",
  },
  chatHeader: {
    sessionActions: "Действия с сессией",
    noFolder: "Без папки",
  },
};

export const sidebarEn: typeof sidebarRu = {
  sidebar: {
    newSession: "New session",
    settings: "Settings",
    archive: "Archive",
    toggle: "Hide sidebar",
    pin: "Pin sidebar",
    search: "Search",
    emptyTitle: "No projects yet",
    emptyHint: "They appear after the first session",
    sessionActions: "Actions for session «{{title}}»",
    renameField: "Session name",
    renameHint: "{{enter}} save · {{esc}} cancel",
    noFolder: "No folder",
  },
  sessionMenu: {
    rename: "Rename",
    reveal: "Show in Finder",
    delete: "Delete…",
  },
  deleteSession: {
    title: "Delete session «{{title}}»?",
    body: "The transcript is deleted for good",
    cancel: "Cancel",
    confirm: "Delete",
  },
  chatHeader: {
    sessionActions: "Session actions",
    noFolder: "No folder",
  },
};

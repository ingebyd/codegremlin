// Strings of DES-144: the card of an HTML file in the transcript and the «Просмотр» tab of the right panel. Spread
// into ru.ts and en.ts under keys of their own.

export const des144Ru = {
  htmlFile: {
    written: "Создан",
    edited: "Изменён",
    overwritten: "Перезаписан",
    saved: "Сохранён",
    /** The card's accessible name and tooltip. */
    open: "Открыть просмотр {{name}}",
    lint_one: "{{count}} недочёт",
    lint_few: "{{count}} недочёта",
    lint_many: "{{count}} недочётов",
    lint_other: "{{count}} недочёта",
    lintHint: "Проверка HTML нашла недочёты: агент видит их список в результате инструмента",
  },
  htmlPreview: {
    tab: "Просмотр",
    close: "Закрыть просмотр",
    refresh: "Обновить",
    openInBrowser: "Открыть в браузере",
    reveal: "Показать в Finder",
    width: "Ширина",
    widths: { phone: "Телефон", tablet: "Планшет", desktop: "Десктоп" },
    /** The iframe's title. */
    frame: "Просмотр {{name}}",
    loading: "Загрузка…",
    errors: {
      session_unknown: "Сессия недоступна: нет связи с демоном или сессия удалена",
      outside: "Файл вне рабочей папки сессии: просмотр показывает только её файлы",
      not_html: "Это не HTML-файл",
      missing: "Файл не найден",
      too_large: "Файл слишком большой для просмотра ({{size}})",
      unavailable: "Просмотр работает только в приложении",
    },
  },
};

export const des144En: typeof des144Ru = {
  htmlFile: {
    written: "Created",
    edited: "Edited",
    overwritten: "Overwritten",
    saved: "Saved",
    open: "Open preview of {{name}}",
    lint_one: "{{count}} issue",
    lint_few: "{{count}} issues",
    lint_many: "{{count}} issues",
    lint_other: "{{count}} issues",
    lintHint: "The HTML check found issues: the agent sees their list in the tool result",
  },
  htmlPreview: {
    tab: "Preview",
    close: "Close preview",
    refresh: "Refresh",
    openInBrowser: "Open in browser",
    reveal: "Show in Finder",
    width: "Width",
    widths: { phone: "Phone", tablet: "Tablet", desktop: "Desktop" },
    frame: "Preview of {{name}}",
    loading: "Loading…",
    errors: {
      session_unknown: "The session is not available: no connection to the daemon, or the session was deleted",
      outside: "The file is outside the session's working folder: the preview shows only its files",
      not_html: "Not an HTML file",
      missing: "File not found",
      too_large: "The file is too large to preview ({{size}})",
      unavailable: "The preview works only in the app",
    },
  },
};

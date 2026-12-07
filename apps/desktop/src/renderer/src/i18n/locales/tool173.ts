// Strings of TOOL-173: tool groups on demand. «Группы инструментов» in «Среда» of the right panel (the session's
// enabled groups and their cost in tokens) and «Группы с начала сессии» of the settings. Spread into ru.ts and en.ts
// under keys of their own.

export const tool173Ru = {
  toolGroups: {
    names: {
      browser: "Браузер",
      web: "Веб",
      drawing: "Рисование",
      canvas: "Холст",
      tasks: "Чипы",
      memory: "Память",
      dev_server: "Дев-сервер",
      image_gen: "Картинки",
    },
    block: {
      title: "Группы инструментов",
    },
    settings: {
      title: "Группы с начала сессии",
      hint: "Модели с окном до 8K начинают только с ядра; остальные группы модель включает сама, когда они нужны",
      errors: {
        tool_groups_settings_invalid: "Демон не принял список групп",
        config_write_failed: "Не удалось записать настройки в config.json",
        unsupported_by_daemon: "Демон старой версии не знает групп инструментов",
        not_connected: "Нет связи с демоном",
        other: "Не удалось сохранить ({{code}})",
      },
    },
  },
};

export const tool173En: typeof tool173Ru = {
  toolGroups: {
    names: {
      browser: "Browser",
      web: "Web",
      drawing: "Drawing",
      canvas: "Canvas",
      tasks: "Chips",
      memory: "Memory",
      dev_server: "Dev server",
      image_gen: "Images",
    },
    block: {
      title: "Tool groups",
    },
    settings: {
      title: "Groups from the session start",
      hint: "Models with a window up to 8K start with the core only; the model turns on other groups itself when it needs them",
      errors: {
        tool_groups_settings_invalid: "The daemon refused the list of groups",
        config_write_failed: "Could not write the settings to config.json",
        unsupported_by_daemon: "The daemon is too old for tool groups",
        not_connected: "No link to the daemon",
        other: "Could not save ({{code}})",
      },
    },
  },
};

// Strings of CLI-237: «Командная строка» of the settings, the `gremlin` command in ~/.local/bin. Spread into ru.ts and
// en.ts under a key of its own; the menu item is `settings.sections.cli` (settings.ts).

export const cli237Ru = {
  cliCommand: {
    subtitle: "Команда gremlin запускает Code Gremlin из терминала, скриптов и других агентов (Claude Code, Codex)",
    command: "Команда",
    /** The command itself, as typed in a terminal. */
    name: "gremlin",
    status: "Состояние",
    path: "Путь",
    version: "Версия",
    app: "Приложение",
    install: "Установить команду",
    reinstall: "Переустановить",
    remove: "Удалить команду",
    states: {
      absent: "Не установлена",
      installed: "Установлена",
      stale: "Установлена другой копией или версией приложения",
      foreign: "В {{path}} уже есть другой файл gremlin, приложение его не трогает",
      loading: "Проверка…",
    },
    disabled: {
      dev: "Недоступно в dev-сборке: команда запускает демон из собранного приложения",
      transient: "Приложение запущено из образа диска или временной копии. Перенесите Code Gremlin в «Программы» и откройте оттуда",
      system: "Команды gremlin на Windows пока нет",
    },
    pathMissing: "Папки {{dir}} нет в PATH. Добавьте в ~/.zshrc строку и откройте новое окно терминала:",
    pathUnknown: "Не удалось проверить PATH. Если команда gremlin не находится, добавьте в ~/.zshrc строку:",
    usage: "Справка: gremlin --help; руководство для агентов: gremlin help agents",
    errors: {
      dev: "Недоступно в dev-сборке",
      transient: "Перенесите Code Gremlin в «Программы» и откройте оттуда",
      system: "Команды gremlin на Windows пока нет",
      foreign: "В этом месте уже есть другой файл gremlin, приложение его не перезаписывает и не удаляет",
      write_failed: "Не удалось записать команду: {{detail}}",
      remove_failed: "Не удалось удалить команду: {{detail}}",
    },
  },
};

export const cli237En: typeof cli237Ru = {
  cliCommand: {
    subtitle: "The gremlin command runs Code Gremlin from a terminal, scripts and other agents (Claude Code, Codex)",
    command: "Command",
    name: "gremlin",
    status: "Status",
    path: "Path",
    version: "Version",
    app: "App",
    install: "Install command",
    reinstall: "Reinstall",
    remove: "Remove command",
    states: {
      absent: "Not installed",
      installed: "Installed",
      stale: "Installed by another copy or version of the app",
      foreign: "Another gremlin file is already at {{path}}; the app leaves it alone",
      loading: "Checking…",
    },
    disabled: {
      dev: "Not available in a dev build: the command runs the daemon of the packaged app",
      transient: "The app runs from a disk image or a temporary copy. Move Code Gremlin to Applications and open it from there",
      system: "There is no gremlin command on Windows yet",
    },
    pathMissing: "{{dir}} is not on PATH. Add this line to ~/.zshrc and open a new terminal window:",
    pathUnknown: "Could not check PATH. If the gremlin command is not found, add this line to ~/.zshrc:",
    usage: "Help: gremlin --help; guide for agents: gremlin help agents",
    errors: {
      dev: "Not available in a dev build",
      transient: "Move Code Gremlin to Applications and open it from there",
      system: "There is no gremlin command on Windows yet",
      foreign: "Another gremlin file is already there; the app neither overwrites nor removes it",
      write_failed: "Could not write the command: {{detail}}",
      remove_failed: "Could not remove the command: {{detail}}",
    },
  },
};

// Strings of POLISH-065: the «Демон устарел» / «Приложение устарело» strip. Spread into ru.ts and en.ts.

export const polish065Ru = {
  protocol: {
    daemonOutdated: "Демон устарел",
    appOutdated: "Приложение устарело",
    daemonHintOwned: "Перезапустите его, чтобы включить новые возможности",
    daemonHintAttached: "Демон запущен не приложением: остановите его, закройте приложение (⌘Q) и откройте снова, оно запустит свой",
    appHint: "Обновите приложение: новое в демоне здесь не видно",
    versions: "протокол демона {{daemon}}, приложения {{client}}",
    versionsNone: "демон без версии протокола, приложение {{client}}",
    restart: "Перезапустить",
    /** «Перезапустить» while sessions work: the restart stops them, and they do not go on by themselves. */
    confirm_one: "Работа в {{count}} сессии остановится и сама не продолжится",
    confirm_few: "Работа в {{count}} сессиях остановится и сама не продолжится",
    confirm_many: "Работа в {{count}} сессиях остановится и сама не продолжится",
    confirm_other: "Работа в {{count}} сессиях остановится и сама не продолжится",
    restartAnyway: "Перезапустить всё равно",
    cancel: "Отмена",
  },
};

export const polish065En: typeof polish065Ru = {
  protocol: {
    daemonOutdated: "The daemon is outdated",
    appOutdated: "The app is outdated",
    daemonHintOwned: "Restart it to turn on the new features",
    daemonHintAttached: "The app did not start this daemon: stop it, quit the app (⌘Q) and open it again, it starts its own",
    appHint: "Update the app: what is new in the daemon does not show here",
    versions: "daemon protocol {{daemon}}, app {{client}}",
    versionsNone: "daemon without a protocol version, app {{client}}",
    restart: "Restart",
    confirm_one: "The work of {{count}} session stops and does not go on by itself",
    confirm_few: "The work of {{count}} sessions stops and does not go on by itself",
    confirm_many: "The work of {{count}} sessions stops and does not go on by itself",
    confirm_other: "The work of {{count}} sessions stops and does not go on by itself",
    restartAnyway: "Restart anyway",
    cancel: "Cancel",
  },
};

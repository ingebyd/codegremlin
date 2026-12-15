// Strings of REL-129: the app's own updates, the badge in the sidebar and «Обновления» in «Общие».
// Spread into ru.ts and en.ts under a key of its own.

export const rel129Ru = {
  updates: {
    title: "Обновления",
    version: "Версия",
    status: "Состояние",
    check: "Проверить обновления",
    auto: "Проверять автоматически",
    autoHint: "При запуске и каждые 6 часов; новая версия скачивается в фоне",
    dev: "Обновления недоступны в dev-сборке",
    /** Windows until WIN-249. */
    system: "Обновления из приложения на Windows пока не работают: новую версию нужно ставить вручную",
    install: "Обновить и перезапустить",
    /** The badge in the «Настройки» row and its tooltip. */
    badge: "Обновить до {{version}} и перезапустить",
    /** The app's version in the badge's place while no update is ready (POLISH-138). */
    appVersion: "v{{version}}",
    appVersionDev: "v{{version}} dev",
    states: {
      idle: "Установлена последняя версия",
      idleLatest: "Установлена последняя версия ({{version}})",
      never: "Ещё не проверялось",
      checking: "Проверка…",
      downloading: "Загрузка {{version}}…",
      downloadingPercent: "Загрузка {{version}}: {{percent}}%",
      ready: "Версия {{version}} скачана и готова к установке",
      installing: "Установка {{version}}…",
    },
    errors: {
      network: "Не удалось связаться с сервером обновлений",
      rate_limited: "Лимит запросов GitHub исчерпан, попробуйте позже",
      no_archive: "В выпуске {{version}} нет сборки для этого Mac",
      no_checksums: "В выпуске нет контрольных сумм (SHA256SUMS), обновление не скачано",
      checksum_mismatch: "Скачанный архив не совпал с контрольной суммой, обновление отклонено",
      bad_archive: "Архив обновления повреждён или это не Code Gremlin",
      version_mismatch: "Версия приложения в архиве не совпала с выпуском",
      dmg: "Приложение запущено из образа диска. Перенесите Code Gremlin в «Программы» и откройте оттуда",
      translocated: "macOS запустила приложение из временной копии. Перенесите Code Gremlin в «Программы» и откройте оттуда",
      not_writable: "Нет прав на запись в папку приложения. Перенесите Code Gremlin в «Программы»",
      storage: "Не удалось сохранить обновление на диск: проверьте свободное место",
      install_failed: "Не удалось установить обновление, текущая версия не изменилась",
    },
  },
};

export const rel129En: typeof rel129Ru = {
  updates: {
    title: "Updates",
    version: "Version",
    status: "Status",
    check: "Check for updates",
    auto: "Check automatically",
    autoHint: "At launch and every 6 hours; a new version downloads in the background",
    dev: "Updates are not available in a dev build",
    system: "In-app updates do not work on Windows yet: install a new version by hand",
    install: "Update and restart",
    badge: "Update to {{version}} and restart",
    appVersion: "v{{version}}",
    appVersionDev: "v{{version}} dev",
    states: {
      idle: "You have the latest version",
      idleLatest: "You have the latest version ({{version}})",
      never: "Not checked yet",
      checking: "Checking…",
      downloading: "Downloading {{version}}…",
      downloadingPercent: "Downloading {{version}}: {{percent}}%",
      ready: "Version {{version}} is downloaded and ready to install",
      installing: "Installing {{version}}…",
    },
    errors: {
      network: "Could not reach the update server",
      rate_limited: "The GitHub request limit is used up, try again later",
      no_archive: "Release {{version}} has no build for this Mac",
      no_checksums: "The release has no checksums (SHA256SUMS), the update was not downloaded",
      checksum_mismatch: "The downloaded archive does not match its checksum, the update was rejected",
      bad_archive: "The update archive is damaged or is not Code Gremlin",
      version_mismatch: "The app version in the archive does not match the release",
      dmg: "The app runs from a disk image. Move Code Gremlin to Applications and open it from there",
      translocated: "macOS runs the app from a temporary copy. Move Code Gremlin to Applications and open it from there",
      not_writable: "The app's folder is not writable. Move Code Gremlin to Applications",
      storage: "Could not save the update to disk: check the free space",
      install_failed: "Could not install the update, the current version is unchanged",
    },
  },
};

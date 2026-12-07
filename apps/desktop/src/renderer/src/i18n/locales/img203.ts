// Strings of IMG-203: «Картинки» of the settings (the image servers, the folder of a git ComfyUI, the Draw Things
// hint). Generated images in the chat use the strings of the user's images (polish176). Spread into ru.ts and en.ts
// under keys of their own; the section's name is in settings.ts (`settings.sections.images`).

export const img203Ru = {
  settingsImages: {
    subtitle: "ComfyUI и Draw Things на этом Mac: через них агент рисует картинки",
    unsupported: "Демон старой версии не умеет показывать серверы картинок: обновите Code Gremlin",
    refresh: "Обновить",
    refreshing: "Проверяем…",
    servers: "Серверы",
    empty: "Не нашли ComfyUI и Draw Things. Установите ComfyUI Desktop или Draw Things в /Applications или укажите папку ComfyUI из git ниже",
    loading: "Ищем серверы…",
    kinds: {
      "comfyui-desktop": "ComfyUI Desktop",
      "comfyui-git": "ComfyUI из git",
      drawthings: "Draw Things",
      comfyui: "ComfyUI",
    },
    status: {
      running: "Работает",
      starting: "Запускается…",
      stopped: "Остановлен",
    },
    owned: "запущен Code Gremlin",
    foreign: "запущен не Code Gremlin",
    usesOther: "агент использует {{kind}} на {{url}}",
    noPython: "Нет своего окружения Python (venv или .venv в папке): создайте его и поставьте зависимости ComfyUI",
    start: "Запустить",
    stop: "Остановить",
    stopping: "Останавливаем…",
    git: {
      title: "ComfyUI из git",
      folder: "Папка",
      hint: "Папка, где лежит main.py. Папки ~/ComfyUI, ~/Documents/ComfyUI и другие обычные места ищутся сами",
      placeholder: "/Users/you/ComfyUI",
      save: "Сохранить",
      saving: "Сохраняем…",
      clear: "Сбросить",
      notFound: "В этой папке нет ComfyUI: нужны main.py, server.py и папка comfy",
    },
    drawThings: {
      title: "Draw Things",
      hint: "Агент говорит с Draw Things через его HTTP API; включите его в самом Draw Things: настройки, раздел API Server, переключатель HTTP, порт 7860",
    },
    errors: {
      image_server_failed: "Не удалось: {{detail}}",
      image_gen_settings_invalid: "Нужна полная папка, например /Users/you/ComfyUI",
      config_write_failed: "Не удалось записать настройки в config.json",
      unsupported_by_daemon: "Демон старой версии не умеет управлять серверами картинок",
      not_connected: "Нет связи с демоном",
      other: "Не удалось ({{code}})",
    },
  },
};

export const img203En: typeof img203Ru = {
  settingsImages: {
    subtitle: "ComfyUI and Draw Things on this Mac: the agent draws images through them",
    unsupported: "The daemon is too old to show image servers: update Code Gremlin",
    refresh: "Refresh",
    refreshing: "Checking…",
    servers: "Servers",
    empty: "No ComfyUI or Draw Things found. Install ComfyUI Desktop or Draw Things in /Applications, or set the folder of a git ComfyUI below",
    loading: "Looking for servers…",
    kinds: {
      "comfyui-desktop": "ComfyUI Desktop",
      "comfyui-git": "ComfyUI from git",
      drawthings: "Draw Things",
      comfyui: "ComfyUI",
    },
    status: {
      running: "Running",
      starting: "Starting…",
      stopped: "Stopped",
    },
    owned: "started by Code Gremlin",
    foreign: "not started by Code Gremlin",
    usesOther: "the agent uses {{kind}} at {{url}}",
    noPython: "No Python environment of its own (venv or .venv in the folder): create it and install ComfyUI's requirements",
    start: "Start",
    stop: "Stop",
    stopping: "Stopping…",
    git: {
      title: "ComfyUI from git",
      folder: "Folder",
      hint: "The folder with main.py. ~/ComfyUI, ~/Documents/ComfyUI and other usual places are found by themselves",
      placeholder: "/Users/you/ComfyUI",
      save: "Save",
      saving: "Saving…",
      clear: "Clear",
      notFound: "No ComfyUI in this folder: it needs main.py, server.py and the comfy folder",
    },
    drawThings: {
      title: "Draw Things",
      hint: "The agent talks to Draw Things through its HTTP API; turn it on in Draw Things itself: its settings, the API Server section, the HTTP switch, port 7860",
    },
    errors: {
      image_server_failed: "Failed: {{detail}}",
      image_gen_settings_invalid: "A full folder is needed, like /Users/you/ComfyUI",
      config_write_failed: "Could not write the settings to config.json",
      unsupported_by_daemon: "The daemon is too old to control image servers",
      not_connected: "No link to the daemon",
      other: "Failed ({{code}})",
    },
  },
};

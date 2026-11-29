// Strings of POLISH-066: local or cloud in the form of an OpenAI-compatible connection, and what the GUI
// says where a daemon from before M4 (no connections) cannot add one. Spread into ru.ts and en.ts under a
// key of its own.

export const polish066Ru = {
  connectionKind: {
    label: "Где сервер",
    local: "Локальный",
    cloud: "Облако",
    /** After the value while the form follows the URL (nothing chosen yet). */
    byAddress: "по адресу",
    hintLocal: "Свой сервер, в том числе в локальной сети: ключ не обязателен, без облачного кеша, пока сервер не отвечает, ход ждёт",
    hintCloud: "Провайдер в интернете: нужен ключ, кеш промптов облака, ход без ответа провайдера кончается ошибкой",
    /** The settings and the model menu with a daemon from before M4. */
    outdated: "Демон устарел и не знает подключений: перезапустите его, чтобы добавлять их",
  },
  /** On the context of a model in the model menu and the settings' model table when its profile sets it. */
  profileContext: {
    title: "Контекст из профиля модели",
    /** After the size in the model table of the settings (POLISH-071). */
    mark: "из профиля",
  },
};

export const polish066En: typeof polish066Ru = {
  connectionKind: {
    label: "Server",
    local: "Local",
    cloud: "Cloud",
    byAddress: "from the address",
    hintLocal: "Your own server, also one on the local network: a key is optional, no cloud cache, a turn waits while the server does not answer",
    hintCloud: "A provider on the internet: needs a key, the cloud prompt cache, a turn ends with an error when the provider does not answer",
    outdated: "The daemon is outdated and knows no connections: restart it to add them",
  },
  profileContext: {
    title: "Context from the model profile",
    mark: "from profile",
  },
};

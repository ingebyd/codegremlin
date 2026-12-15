// Strings of CONN-252: model servers on the local network. Spread into ru.ts and en.ts under a key of its own.

export const conn252Ru = {
  lan: {
    find: "Найти в локальной сети",
    cancel: "Отменить",
    running: "Ищем серверы в локальной сети: проверено адресов {{checked}} из {{total}}",
    found_one: "В локальной сети найден {{count}} сервер",
    found_few: "В локальной сети найдено {{count}} сервера",
    found_many: "В локальной сети найдено {{count}} серверов",
    found_other: "В локальной сети найдено {{count}} сервера",
    cancelled: "Поиск в локальной сети отменён",
    failed: "Поиск в локальной сети не удался, причина в журнале демона",
    nothing:
      "В локальной сети серверов не найдено. Сервер должен слушать сеть (адрес 0.0.0.0), а у Code Gremlin должен быть доступ к локальной сети: Системные настройки, Конфиденциальность и безопасность, Локальная сеть",
    noNetwork: "Этот Mac не подключён к локальной сети по Wi-Fi или кабелю: искать негде",
    /** The two above on Windows (WIN-245). */
    nothingWindows: "В локальной сети серверов не найдено. Сервер должен слушать сеть (адрес 0.0.0.0), а брандмауэр того компьютера должен пропускать подключения к нему",
    noNetworkWindows: "Этот компьютер не подключён к локальной сети по Wi-Fi или кабелю: искать негде",
    connect: "Подключить",
    /** In the row of a connection or a found server outside this Mac. */
    place: "в локальной сети",
    wildcard: "0.0.0.0 значит «все адреса этого компьютера», поэтому подключаемся к 127.0.0.1. Если сервер на другом компьютере, укажите адрес того компьютера",
    unencrypted: "Адрес без https: промпты, код и ключ идут по сети незашифрованными",
  },
};

export const conn252En: typeof conn252Ru = {
  lan: {
    find: "Find on local network",
    cancel: "Cancel",
    running: "Looking for servers on the local network: {{checked}} of {{total}} addresses checked",
    found_one: "{{count}} server found on the local network",
    found_few: "{{count}} servers found on the local network",
    found_many: "{{count}} servers found on the local network",
    found_other: "{{count}} servers found on the local network",
    cancelled: "The search on the local network was cancelled",
    failed: "The search on the local network failed, the reason is in the daemon's log",
    nothing:
      "No servers found on the local network. The server must listen on the network (address 0.0.0.0), and Code Gremlin needs access to the local network: System Settings, Privacy & Security, Local Network",
    noNetwork: "This Mac is not on a local network over Wi-Fi or cable: there is nowhere to look",
    nothingWindows: "No servers found on the local network. The server must listen on the network (address 0.0.0.0), and the firewall of that computer must let connections to it through",
    noNetworkWindows: "This computer is not on a local network over Wi-Fi or cable: there is nowhere to look",
    connect: "Connect",
    place: "on the local network",
    wildcard: "0.0.0.0 means every address of this computer, so the connection goes to 127.0.0.1. For a server on another computer, enter that computer's address",
    unencrypted: "The address has no https: prompts, code and the key cross the network unencrypted",
  },
};

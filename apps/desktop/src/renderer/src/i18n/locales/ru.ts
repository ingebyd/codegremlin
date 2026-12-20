// Russian dictionary. Every interface string lives here and in en.ts (SPEC 8.1). Keys are grouped
// by the part of the window that shows them; each feature folder adds its own group.
// Plurals use i18next suffixes: _one, _few, _many (Russian), _other.
import { settingsRu } from "./settings";
import { sidebarRu } from "./sidebar";
import { gui015Ru } from "./gui015";
import { polish065Ru } from "./polish065";
import { chip027Ru } from "./chip027";
import { chips025Ru } from "./chips025";
import { chipsRu } from "./chips";
import { cli234Ru } from "./cli234";
import { cli237Ru } from "./cli237";
import { gui033Ru } from "./gui033";
import { permissionsRu } from "./permissions";
import { mcp052Ru } from "./mcp052";
import { conn040Ru } from "./conn040";
import { mcp051Ru } from "./mcp051";
import { mcp055Ru } from "./mcp055";
import { mcp181Ru } from "./mcp181";
import { mcp182Ru } from "./mcp182";
import { mcp184Ru } from "./mcp184";
import { compactionRu } from "./compaction";
import { compact060Ru } from "./compact060";
import { compact063Ru } from "./compact063";
import { polish068Ru } from "./polish068";
import { polish088Ru } from "./polish088";
import { polish066Ru } from "./polish066";
import { polish079Ru } from "./polish079";
import { polish080Ru } from "./polish080";
import { polish081Ru } from "./polish081";
import { polish109Ru } from "./polish109";
import { polish113Ru } from "./polish113";
import { polish117Ru } from "./polish117";
import { rel129Ru } from "./rel129";
import { mem130Ru } from "./mem130";
import { web136Ru } from "./web136";
import { web137Ru } from "./web137";
import { brw154Ru } from "./brw154";
import { brw157Ru } from "./brw157";
import { brw158Ru } from "./brw158";
import { des144Ru } from "./des144";
import { cnv169Ru } from "./cnv169";
import { tool173Ru } from "./tool173";
import { chip218Ru } from "./chip218";
import { rel220Ru } from "./rel220";
import { img203Ru } from "./img203";
import { img209Ru } from "./img209";
import { polish212Ru } from "./polish212";
import { polish176Ru } from "./polish176";
import { des145Ru } from "./des145";
import { des146Ru } from "./des146";
import { des149Ru } from "./des149";
import { talk120Ru } from "./talk120";
import { talk121Ru } from "./talk121";
import { talk122Ru } from "./talk122";
import { conn120Ru } from "./conn120";
import { conn169Ru } from "./conn169";
import { conn252Ru } from "./conn252";
import { conn140Ru } from "./conn140";
import { polish175Ru } from "./polish175";
import { conn141Ru } from "./conn141";
import { polish083Ru } from "./polish083";
import { panel090Ru } from "./panel090";
import { panel091Ru } from "./panel091";
import { panel092Ru } from "./panel092";
import { polish084Ru } from "./polish084";
import { polish085Ru } from "./polish085";
import { role187Ru } from "./role187";
import { role198Ru } from "./role198";
import { role204Ru } from "./role204";
import { polish087Ru } from "./polish087";
import { chat096Ru } from "./chat096";
import { panel093Ru } from "./panel093";
import { chat097Ru } from "./chat097";
import { panel094Ru } from "./panel094";
import { chat098Ru } from "./chat098";
import { chat099Ru } from "./chat099";
import { chat100Ru } from "./chat100";
import { chat101Ru } from "./chat101";
import { link105Ru } from "./link105";
import { link107Ru } from "./link107";
import { polish243Ru } from "./polish243";
import { polish244Ru } from "./polish244";

export const ru = {
  window: {
    title: "Code Gremlin",
  },
  ...settingsRu,
  ...sidebarRu,
  ...gui015Ru,
  ...polish065Ru,
  ...chip027Ru,
  ...chips025Ru,
  ...chipsRu,
  ...gui033Ru,
  ...cli234Ru,
  ...cli237Ru,
  ...permissionsRu,
  ...mcp052Ru,
  ...conn040Ru,
  ...mcp051Ru,
  ...mcp055Ru,
  ...mcp181Ru,
  ...mcp182Ru,
  ...mcp184Ru,
  ...compactionRu,
  ...compact060Ru,
  ...compact063Ru,
  ...polish068Ru,
  ...polish088Ru,
  ...polish066Ru,
  ...polish079Ru,
  ...polish080Ru,
  ...polish081Ru,
  ...polish109Ru,
  ...polish113Ru,
  ...polish117Ru,
  ...rel129Ru,
  ...mem130Ru,
  ...web136Ru,
  ...web137Ru,
  ...brw154Ru,
  ...brw157Ru,
  ...brw158Ru,
  ...des144Ru,
  ...cnv169Ru,
  ...tool173Ru,
  ...chip218Ru,
  ...rel220Ru,
  ...img203Ru,
  ...img209Ru,
  ...polish212Ru,
  ...polish176Ru,
  ...des145Ru,
  ...des146Ru,
  ...des149Ru,
  ...talk120Ru,
  ...talk121Ru,
  ...talk122Ru,
  ...conn120Ru,
  ...conn169Ru,
  ...conn252Ru,
  ...conn140Ru,
  ...polish175Ru,
  ...conn141Ru,
  ...polish083Ru,
  ...panel090Ru,
  ...panel091Ru,
  ...panel092Ru,
  ...polish084Ru,
  ...polish085Ru,
  ...role187Ru,
  ...role198Ru,
  ...role204Ru,
  ...polish087Ru,
  ...chat096Ru,
  ...panel093Ru,
  ...chat097Ru,
  ...panel094Ru,
  ...chat098Ru,
  ...chat099Ru,
  ...chat100Ru,
  ...chat101Ru,
  ...link105Ru,
  ...link107Ru,
  ...polish243Ru,
  ...polish244Ru,
  chat: {
    newSessionTitle: "Новая сессия",
  },
  transcript: {
    waiting: "Модель увидит после текущего ответа",
    code: {
      copy: "Копировать",
      copied: "Скопировано",
    },
    tool: {
      running: "идёт · {{seconds}} s",
      exitCode: "код {{code}}",
      done: "Выполнено",
      failed: "Ошибка",
    },
    thinking: {
      done: "Размышления",
      live: "Размышляет",
    },
    turnError: {
      title: "Ход прервался",
      body: {
        llm_unreachable: "Сервер модели {{url}} не отвечает, ход остановлен",
        llm_error: "Сервер модели вернул ошибку, ход остановлен",
        internal: "Внутренняя ошибка демона, ход остановлен",
        save_failed: "Не удалось сохранить сессию на диск",
        context_overflow: "Запрос не поместился в окно модели, ход остановлен",
        shutting_down: "Демон завершает работу, ход остановлен",
        other: "Ход остановлен из-за ошибки",
      },
    },
    footnotes: {
      label: "Примечания",
      back: "Назад к тексту",
    },
    openError: "Не удалось открыть сессию",
    stopped: "Ход остановлен",
  },
  composer: {
    placeholder: "Ответить или поставить задачу",
    placeholderRunning: "↵ отправить, ⌘↵ в очередь",
    placeholderNew: "Опишите задачу",
    placeholderOffline: "Отправка недоступна, пока нет связи с демоном",
    attach: "Вложения",
    send: "Отправить",
    stop: "Остановить",
    start: "Начать",
    pickModel: "Выбрать модель",
    pickFolder: "Выбрать папку",
    connectionOffline: "{{connection}} · нет связи",
    mode: {
      ask: "Запрос",
      auto: "Авто",
      bypass: "Bypass",
    },
    queue: {
      count_one: "{{count}} сообщение в очереди",
      count_few: "{{count}} сообщения в очереди",
      count_many: "{{count}} сообщений в очереди",
      count_other: "{{count}} сообщения в очереди",
      sendNow: "Отправить сейчас",
      edit: "Изменить",
      remove: "Убрать из очереди",
      staleAnswer: "Ответ на прежний вопрос итога хода: сам не уйдёт",
    },
  },
  modelMenu: {
    context: "{{value}}k",
    loaded: "загружена",
    serverOff: "сервер выключен",
    rediscover: "Найти серверы снова",
    addConnection: "Добавить подключение",
    offHintLlama: "Включите сервер в llama.app, и его модели появятся здесь",
    offHint: "Запустите сервер на {{address}}, и его модели появятся здесь",
    noModels: "На сервере нет моделей",
    noKey: "нет ключа",
    needsKey: "нужен ключ",
    notAnswering: "не отвечает",
    checking: "Проверяем сервер…",
    hints: {
      lmstudio_server_off: "Включите сервер в LM Studio, и его модели появятся здесь",
      auth_required: "Сервер просит ключ: задайте его в настройках подключения",
      noKey: "Задайте ключ в настройках подключения, и модели появятся здесь",
      cloudOff: "Провайдер не отвечает. Проверьте сеть и адрес подключения",
      found: "Сервер найден. Добавьте подключение, чтобы выбрать его модели",
    },
  },
  newSession: {
    title: "Новая сессия в {{project}}",
    project: "Проект",
    model: "Модель",
    permissions: "Разрешения",
    emptyChat: "Выберите модель и опишите задачу",
    needsFolder: "Выберите папку проекта",
    hintLoaded: "Загружена, контекст {{size}}",
    hintNotLoaded: "Не загружена, контекст {{size}}",
    hintOffline: "Сервер не отвечает",
    hintContext: "Контекст {{size}}",
    errors: {
      noModel: "Сервер модели не отдал ни одной модели",
      notConnected: "Нет связи с демоном",
      connectionLost: "Связь с демоном прервалась, сессия могла не создаться",
      llmUnreachable: "Сервер модели не отвечает",
      shuttingDown: "Демон останавливается",
      other: "Не удалось создать сессию ({{code}})",
    },
  },
  common: {
    sessions_one: "{{count}} сессия",
    sessions_few: "{{count}} сессии",
    sessions_many: "{{count}} сессий",
    sessions_other: "{{count}} сессии",
  },
};

export type Dictionary = typeof ru;

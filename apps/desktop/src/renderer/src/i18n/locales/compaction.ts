// Strings of COMPACT-059: the compaction strip of the transcript, the compaction under way, its failures
// by code and «Сжать контекст» of the session menu. Spread into ru.ts and en.ts under a key of its own.

export const compactionRu = {
  compaction: {
    /** The strip: «Контекст сжат: было 27.9k, стало 6.3k, пересказ». */
    strip: "Контекст сжат: было {{before}}, стало {{after}}, {{method}}",
    /** A method that did not help and the one that did the compaction instead (Jev, COMPACT-058). */
    stripFallback: "Контекст сжат: было {{before}}, стало {{after}}, {{method}} ({{from}} не помог)",
    /** Tokens: «27.9k»; below a thousand the number itself. */
    tokensK: "{{value}}k",
    method: {
      summary: "пересказ",
      jev: "Jev",
    },
    trigger: {
      auto: "автоматически, контекст заполнился до порога",
      manual: "вручную",
      overflow: "после переполнения окна модели",
    },
    /** First line of the expanded strip. */
    meta: "{{trigger}} · {{time}} · окно {{window}}",
    summarized_one: "Пересказано {{count}} сообщение",
    summarized_few: "Пересказано {{count}} сообщения",
    summarized_many: "Пересказано {{count}} сообщений",
    summarized_other: "Пересказано {{count}} сообщения",
    kept_one: "ещё {{count}} модель получает как есть",
    kept_few: "ещё {{count}} модель получает как есть",
    kept_many: "ещё {{count}} модель получает как есть",
    kept_other: "ещё {{count}} модель получает как есть",
    /** Heading of the summary in the expanded strip. */
    summaryTitle: "Сводка, которую получает модель вместо старых ходов",
    /** Why the first method did not help (the reason: jevReason by the daemon's code, COMPACT-060). */
    fallback: "{{from}} не помог: {{reason}}",
    /** A Jev compaction (COMPACT-060): messages before the point the model no longer gets as they were. */
    changed_one: "Изменено или убрано {{count}} сообщение",
    changed_few: "Изменено или убрано {{count}} сообщения",
    changed_many: "Изменено или убрано {{count}} сообщений",
    changed_other: "Изменено или убрано {{count}} сообщения",
    jevCalls: "Вызовы инструментов: {{calls}}; убрано с результатом {{callsDropped}}, результат обрезан {{resultsDropped}}, оставлено {{kept}}. История сообщений меньше на {{reduction}}%",
    jevRequests: "Запросов к OpenRouter: {{requests}}",
    jevUsage: "Запросов к OpenRouter: {{requests}} · токенов {{input}} на входе, {{output}} на выходе",
    droppedTitle: "Что убрал Jev",
    droppedAction: {
      call: "вызов с результатом",
      result: "результат обрезан",
    },
    droppedAll: "Показать все ({{count}})",
    droppedRest: "и ещё {{count}}, не вошедших в список",
    /** The compaction under way. */
    running: "Контекст сжимается: {{method}}",
    /** A manual compaction waiting for a run slot of its connection (POLISH-069). */
    queued: "Сжатие контекста ждёт очереди: {{method}}",
    runningSeconds: " · {{seconds}} s",
    /** A failed compaction, by trigger. */
    failed: {
      auto: "Автосжатие не удалось: {{reason}}. Ход идёт без него",
      manual: "Сжать контекст не удалось: {{reason}}",
      overflow: "Сжатие после переполнения не удалось: {{reason}}",
    },
    reason: {
      llm_error: "сервер модели вернул ошибку на запрос сводки",
      llm_unreachable: "сервер модели не отвечает",
      empty_summary: "модель дважды вернула пустую сводку",
      summary_cut: "сводка дважды упёрлась в предел длины ответа",
      invalid_view: "способ сжатия разорвал вызов инструмента и его результат",
      no_gain: "сжатый контекст не вышел бы меньше прежнего",
      window_too_small: "окно модели слишком мало для запроса сводки",
      other: "причина {{reason}}",
    },
    /** Outcomes that are not a failure of the method. */
    nothingToCompact: "Сжимать пока нечего: старых ходов для пересказа нет",
    aborted: "Сжатие контекста остановлено",
    saveFailed: "Контекст сжат, но запись о сжатии не легла на диск: после перезапуска демона её не будет",
    notConnected: "Нет связи с демоном, сжатие не запущено",
    connectionLost: "Связь с демоном прервалась до его ответа: чем кончилось сжатие, будет видно после переподключения",
    unknownSession: "Сессии больше нет, сжимать нечего",
    otherError: "Сжать контекст не удалось",
  },
  sessionMenuCompact: {
    compact: "Сжать контекст",
  },
};

export const compactionEn = {
  compaction: {
    strip: "Context compacted: {{before}} to {{after}}, {{method}}",
    stripFallback: "Context compacted: {{before}} to {{after}}, {{method}} ({{from}} did not help)",
    tokensK: "{{value}}k",
    method: {
      summary: "summary",
      jev: "Jev",
    },
    trigger: {
      auto: "automatically, the context reached the threshold",
      manual: "manually",
      overflow: "after the model's window overflowed",
    },
    meta: "{{trigger}} · {{time}} · window {{window}}",
    summarized_one: "{{count}} message summarized",
    summarized_other: "{{count}} messages summarized",
    kept_one: "{{count}} more goes to the model as is",
    kept_other: "{{count}} more go to the model as is",
    summaryTitle: "Summary the model gets instead of the older turns",
    fallback: "{{from}} did not help: {{reason}}",
    changed_one: "{{count}} message changed or removed",
    changed_other: "{{count}} messages changed or removed",
    jevCalls: "Tool calls: {{calls}}; removed with the result {{callsDropped}}, result cut {{resultsDropped}}, kept {{kept}}. The message history is {{reduction}}% smaller",
    jevRequests: "Requests to OpenRouter: {{requests}}",
    jevUsage: "Requests to OpenRouter: {{requests}} · {{input}} tokens in, {{output}} out",
    droppedTitle: "What Jev removed",
    droppedAction: {
      call: "call with result",
      result: "result cut",
    },
    droppedAll: "Show all ({{count}})",
    droppedRest: "and {{count}} more not in the list",
    running: "Compacting the context: {{method}}",
    queued: "Context compaction is waiting in the queue: {{method}}",
    runningSeconds: " · {{seconds}} s",
    failed: {
      auto: "Automatic compaction failed: {{reason}}. The turn goes on without it",
      manual: "Could not compact the context: {{reason}}",
      overflow: "Compaction after the overflow failed: {{reason}}",
    },
    reason: {
      llm_error: "the model server returned an error to the summary request",
      llm_unreachable: "the model server does not answer",
      empty_summary: "the model returned an empty summary twice",
      summary_cut: "the summary hit the reply length limit twice",
      invalid_view: "the method broke a tool call apart from its result",
      no_gain: "the compacted context would not be smaller",
      window_too_small: "the model's window is too small for a summary request",
      other: "reason {{reason}}",
    },
    nothingToCompact: "Nothing to compact yet: no older turns to summarize",
    aborted: "Context compaction stopped",
    saveFailed: "The context is compacted, but the record did not reach the disk: a daemon restart will lose it",
    notConnected: "No connection to the daemon, compaction not started",
    connectionLost: "The link to the daemon dropped before its answer: the outcome shows after the reconnect",
    unknownSession: "The session is gone, nothing to compact",
    otherError: "Could not compact the context",
  },
  sessionMenuCompact: {
    compact: "Compact context",
  },
};

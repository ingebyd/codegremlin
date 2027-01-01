// Strings of PANEL-090: the «Контекст» block of the right panel (DESIGN-SPEC 8.1). Spread into ru.ts and en.ts
// under a key of its own. Numbers come formatted for the language («545,8 тыс.», «1 млн»).

export const panel090Ru = {
  contextBlock: {
    title: "Контекст",
    used: "Использовано {{percent}}",
    untilCompact: "До автосжатия {{tokens}}",
    compactAt: "Автосжатие при {{percent}}",
    compactAtHint: "Порог автосжатия этой сессии, от 50 до 90 %",
    compactAtFailed: "Порог не сохранился",
    compactAtHeld: "Порог не записан на диск, действует до перезапуска",
    compact: "Сжать сессию",
    categories: {
      messages: "Сообщения",
      toolOutput: "Вывод инструментов",
      tools: "Описания инструментов",
      mcpTools: "Описания MCP-инструментов",
      systemPrompt: "Системный промпт",
      buffer: "Буфер автосжатия",
      free: "Свободно",
    },
  },
};

export const panel090En: typeof panel090Ru = {
  contextBlock: {
    title: "Context",
    used: "{{percent}} used",
    untilCompact: "{{tokens}} until auto-compaction",
    compactAt: "Auto-compaction at {{percent}}",
    compactAtHint: "Auto-compaction threshold of this session, 50 to 90%",
    compactAtFailed: "The threshold was not saved",
    compactAtHeld: "The threshold is not on disk, it holds until a restart",
    compact: "Compact session",
    categories: {
      messages: "Messages",
      toolOutput: "Tool output",
      tools: "Tool definitions",
      mcpTools: "MCP tool definitions",
      systemPrompt: "System prompt",
      buffer: "Auto-compaction buffer",
      free: "Free space",
    },
  },
};

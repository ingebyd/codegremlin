// Strings of MCP-055: images of tool results and results of a script's calls in the transcript. Spread
// into ru.ts and en.ts under keys of their own (a spread replaces a whole top-level key).

export const mcp055Ru = {
  toolResult: {
    /** Result summary of a call that returned images. */
    images_one: "{{count}} картинка",
    images_few: "{{count}} картинки",
    images_many: "{{count}} картинок",
    images_other: "{{count}} картинки",
    /** Alt text of an image of a result. */
    imageAlt: "Картинка {{n}} из результата {{tool}}",
    /** An image the daemon did not send (too large, too many, not a raster type). */
    imageHidden: "картинка {{type}}, {{size}}: не показана",
    /** Label of what a script's call gave the script. */
    result: "результат",
    /** The result is cut by the daemon. */
    resultCut: "показано начало, всего {{size}}",
    /** The result was not kept (the script's results used their budget). */
    resultOmitted: "результат не сохранён ({{size}})",
  },
  mcpLogin: {
    /** The daemon gave a sign-in address that is not a web page: it is not opened. */
    urlInvalid: "Адрес входа не http(s), он не открыт",
  },
  bytes: {
    b: "{{value}} Б",
    kb: "{{value}} КБ",
    mb: "{{value}} МБ",
  },
};

export const mcp055En = {
  toolResult: {
    images_one: "{{count}} image",
    images_other: "{{count}} images",
    imageAlt: "Image {{n}} of the result of {{tool}}",
    imageHidden: "{{type}} image, {{size}}: not shown",
    result: "result",
    resultCut: "beginning shown, {{size}} in all",
    resultOmitted: "result not kept ({{size}})",
  },
  mcpLogin: {
    urlInvalid: "The sign-in address is not http(s); it was not opened",
  },
  bytes: {
    b: "{{value}} B",
    kb: "{{value}} KB",
    mb: "{{value}} MB",
  },
};

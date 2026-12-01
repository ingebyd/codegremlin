// Strings of BRW-158: a dev server's address and a drawing of the HTML preview opened in the «Браузер» tab. Spread into
// ru.ts and en.ts under keys of their own.

export const brw158Ru = {
  devServerCall: {
    /** The button next to a `dev_server start` line whose server still runs. */
    open: "Открыть {{url}} во вкладке «Браузер»",
  },
  htmlPreviewApp: {
    /** The preview's button next to «Открыть в браузере». */
    openInApp: "Открыть во встроенном браузере",
  },
};

export const brw158En: typeof brw158Ru = {
  devServerCall: {
    open: "Open {{url}} in the «Browser» tab",
  },
  htmlPreviewApp: {
    openInApp: "Open in the built-in browser",
  },
};

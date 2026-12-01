// Strings of DES-145: «PNG» and «PDF» of the HTML preview. Spread into ru.ts and en.ts under a key of its own.

export const des145Ru = {
  htmlExport: {
    png: "PNG",
    pdf: "PDF",
    /** The buttons' accessible names and tooltips. */
    pngHint: "Сохранить картинку PNG",
    pdfHint: "Сохранить документ PDF (у слайдов страница на слайд)",
    working: "Сохраняю {{format}}…",
    saved: "Сохранено: {{name}}",
    errors: {
      session_unknown: "Не удалось сохранить: сессия недоступна",
      outside: "Не удалось сохранить: файл вне рабочей папки сессии",
      not_html: "Не удалось сохранить: это не HTML-файл",
      missing: "Не удалось сохранить: файл не найден",
      too_large: "Не удалось сохранить: файл слишком большой ({{size}})",
      busy: "Предыдущее сохранение ещё идёт",
      render_failed: "Не удалось отрисовать страницу для сохранения",
      write_failed: "Не удалось записать файл: проверьте папку и права",
      unavailable: "Сохранение работает только в приложении",
    },
  },
};

export const des145En: typeof des145Ru = {
  htmlExport: {
    png: "PNG",
    pdf: "PDF",
    pngHint: "Save as a PNG image",
    pdfHint: "Save as a PDF document (a page per slide for slides)",
    working: "Saving {{format}}…",
    saved: "Saved: {{name}}",
    errors: {
      session_unknown: "Cannot save: the session is not available",
      outside: "Cannot save: the file is outside the session's working folder",
      not_html: "Cannot save: not an HTML file",
      missing: "Cannot save: file not found",
      too_large: "Cannot save: the file is too large ({{size}})",
      busy: "The previous save is still under way",
      render_failed: "Cannot render the page to save it",
      write_failed: "Cannot write the file: check the folder and its permissions",
      unavailable: "Saving works only in the app",
    },
  },
};

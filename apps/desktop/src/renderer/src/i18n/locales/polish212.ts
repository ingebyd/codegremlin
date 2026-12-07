// Strings of POLISH-212: the right-click menu of a chat picture and its note. Spread into ru.ts and en.ts under a key
// of their own.

export const polish212Ru = {
  imageCopy: {
    /** The menu's one item. */
    copy: "Скопировать картинку",
    /** The note while a picture the chat holds without its data is read by name. */
    pending: "Загружаем картинку…",
    copied: "Картинка скопирована",
    /** The picture cannot be read from the session's folder any more. */
    missing: "Картинки {{name}} больше нет: её удалили или её нельзя прочитать",
    failed: "Не удалось скопировать картинку",
  },
};

export const polish212En: typeof polish212Ru = {
  imageCopy: {
    copy: "Copy image",
    pending: "Loading the image…",
    copied: "Image copied",
    missing: "Image {{name}} is gone: it was deleted or cannot be read",
    failed: "Could not copy the image",
  },
};

// Strings of DES-146: comments on the HTML preview. Spread into ru.ts and en.ts under a key of its own.

export const des146Ru = {
  htmlComments: {
    /** The toolbar button: accessible name and tooltip. */
    toggle: "Комментарии",
    toggleHint: "Комментарии: выберите элемент или обведите участок",
    hint: "Нажмите на элемент или обведите участок мышью",
    /** DES-149: the comments wait over the composer and leave with the next message. */
    queued: "В очереди над полем ввода: {{count}}",
    pin: "Комментарий {{n}}: {{text}}",
    lost: "Элемент не найден на странице",
    newTitle: "Новый комментарий",
    editTitle: "Комментарий",
    input: "Текст комментария",
    placeholder: "Что изменить?",
    area: "Участок: элементов {{count}}",
    add: "Добавить",
    save: "Сохранить",
    cancel: "Отмена",
    delete: "Удалить",
    /** The head of a sent comments message in the transcript. */
    messageHead: "Комментарии к просмотру ({{count}})",
  },
};

export const des146En: typeof des146Ru = {
  htmlComments: {
    toggle: "Comments",
    toggleHint: "Comments: pick an element or circle an area",
    hint: "Click an element or circle an area with the mouse",
    queued: "Queued above the message box: {{count}}",
    pin: "Comment {{n}}: {{text}}",
    lost: "The element is not on the page any more",
    newTitle: "New comment",
    editTitle: "Comment",
    input: "Comment text",
    placeholder: "What to change?",
    area: "Area: {{count}} elements",
    add: "Add",
    save: "Save",
    cancel: "Cancel",
    delete: "Delete",
    messageHead: "Preview comments ({{count}})",
  },
};

// Strings of POLISH-176: pictures in messages. The composer's picture chips (thumbnail, «×», the mark of a model without
// vision), its errors, and the pictures of a user message in the transcript. Spread into ru.ts and en.ts under a key of
// their own.

export const polish176Ru = {
  images: {
    attach: "Прикрепить картинку",
    remove: "Убрать картинку {{name}}",
    noVision: "Модель не видит картинки",
    noVisionHint: "Сообщение уйдёт, но модель получит вместо картинки строку о ней",
    alt: "Картинка {{name}}",
    open: "Открыть картинку {{name}}",
    close: "Закрыть",
    loading: "Загрузка картинки…",
    missing: "Картинка {{name}} недоступна",
    queued_one: "{{count}} картинка",
    queued_few: "{{count}} картинки",
    queued_many: "{{count}} картинок",
    queued_other: "{{count}} картинки",
    errors: {
      type: "Можно прикрепить только картинки PNG, JPEG, GIF или WebP",
      decode: "Не удалось прочитать картинку",
      size: "Картинка слишком большая даже после сжатия",
      count: "В сообщении не больше {{max}} картинок",
      unsupported: "Демон старой версии не принимает картинки",
    },
  },
};

export const polish176En: typeof polish176Ru = {
  images: {
    attach: "Attach an image",
    remove: "Remove image {{name}}",
    noVision: "The model cannot see images",
    noVisionHint: "The message is sent, but the model gets a line about the image instead of the image",
    alt: "Image {{name}}",
    open: "Open image {{name}}",
    close: "Close",
    loading: "Loading the image…",
    missing: "Image {{name}} is not available",
    queued_one: "{{count}} image",
    queued_few: "{{count}} images",
    queued_many: "{{count}} images",
    queued_other: "{{count}} images",
    errors: {
      type: "Only PNG, JPEG, GIF or WebP images can be attached",
      decode: "Could not read the image",
      size: "The image is too large even after downscaling",
      count: "A message takes at most {{max}} images",
      unsupported: "An older daemon does not take images",
    },
  },
};

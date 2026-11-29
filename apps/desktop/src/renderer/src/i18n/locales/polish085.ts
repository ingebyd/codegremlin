// Strings of POLISH-085: the model of an open session changes from its composer's model menu (and from the model
// server block, GUI-015); the transcript bar of a change; why a change failed. Spread into ru.ts and en.ts under
// a key of its own.

export const polish085Ru = {
  modelChange: {
    strip: "Модель: {{from}} → {{to}}",
    withConnection: "{{model}} · {{connection}}",
    pending: "Со следующего хода: {{model}}",
    button: "Сменить модель",
    error: {
      unknown_connection: "Подключения {{connection}} больше нет: модель не сменилась",
      api_key_required: "У подключения {{connection}} нет ключа: модель не сменилась",
      keychain_failed: "Не удалось прочитать ключ подключения: модель не сменилась",
      unknown_model: "Модели {{modelId}} нет в каталоге {{connection}}: модель не сменилась",
      model_not_found: "Сервер {{connection}} не знает модель {{modelId}}: модель не сменилась",
      save_failed: "Смена модели не сохранилась на диск: после перезапуска демона будет прежняя модель",
      unknown_session: "Сессии больше нет",
      shutting_down: "Демон останавливается: модель не сменилась",
      not_connected: "Нет связи с демоном: модель не сменилась",
      connection_lost: "Связь с демоном прервалась: модель могла не смениться",
      other: "Модель не сменилась ({{code}})",
    },
  },
};

export const polish085En: typeof polish085Ru = {
  modelChange: {
    strip: "Model: {{from}} → {{to}}",
    withConnection: "{{model}} · {{connection}}",
    pending: "From the next turn: {{model}}",
    button: "Change model",
    error: {
      unknown_connection: "The connection {{connection}} is gone: the model did not change",
      api_key_required: "The connection {{connection}} has no key: the model did not change",
      keychain_failed: "Could not read the connection's key: the model did not change",
      unknown_model: "{{connection}} has no model {{modelId}} in its catalog: the model did not change",
      model_not_found: "The server {{connection}} does not know model {{modelId}}: the model did not change",
      save_failed: "The change of the model was not saved to disk: after a daemon restart the old model is back",
      unknown_session: "The session is gone",
      shutting_down: "The daemon is stopping: the model did not change",
      not_connected: "No connection to the daemon: the model did not change",
      connection_lost: "The connection to the daemon was lost: the model may not have changed",
      other: "The model did not change ({{code}})",
    },
  },
};

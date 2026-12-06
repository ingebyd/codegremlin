// Strings of ROLE-187: the role picker next to the permission mode (the session composer and the new session screen),
// the transcript line of a role change, why a change failed. Role names and descriptions come from the daemon
// (`init.roles`). Spread into ru.ts and en.ts under a key of its own.

export const role187Ru = {
  roles: {
    label: "Роль: {{role}}",
    field: "Роль",
    smallModel: "Нужна модель с окном от 32K",
    pending: "Со следующего хода: {{role}}",
    strip: "Роль: {{role}}",
    stripSmallModel: "Роль: {{role}} (модель мала для роли {{from}})",
    error: {
      small_model: "Нужна модель с окном от 32K: роль не сменилась",
      session_kind: "Эта роль не для такой сессии: роль не сменилась",
      unknown_role: "Демон не знает эту роль: роль не сменилась",
      save_failed: "Смена роли не сохранилась на диск: после перезапуска демона будет прежняя роль",
      unknown_session: "Сессии больше нет",
      shutting_down: "Демон останавливается: роль не сменилась",
      not_connected: "Нет связи с демоном: роль не сменилась",
      connection_lost: "Связь с демоном прервалась: роль могла не смениться",
      other: "Роль не сменилась ({{code}})",
    },
    createError: {
      small_model: "Эта роль требует модель с окном от 32K: выберите другую роль или модель",
      session_kind: "Эта роль не для такой сессии: выберите другую роль",
      unknown_role: "Демон не знает эту роль: выберите другую роль",
    },
  },
};

export const role187En: typeof role187Ru = {
  roles: {
    label: "Role: {{role}}",
    field: "Role",
    smallModel: "Needs a model with a 32K window or more",
    pending: "From the next turn: {{role}}",
    strip: "Role: {{role}}",
    stripSmallModel: "Role: {{role}} (the model is too small for {{from}})",
    error: {
      small_model: "Needs a model with a 32K window or more: the role did not change",
      session_kind: "This role is not for this kind of session: the role did not change",
      unknown_role: "The daemon does not know this role: the role did not change",
      save_failed: "The change of the role was not saved to disk: after a daemon restart the old role is back",
      unknown_session: "The session is gone",
      shutting_down: "The daemon is stopping: the role did not change",
      not_connected: "No connection to the daemon: the role did not change",
      connection_lost: "The connection to the daemon was lost: the role may not have changed",
      other: "The role did not change ({{code}})",
    },
    createError: {
      small_model: "This role needs a model with a 32K window or more: pick another role or model",
      session_kind: "This role is not for this kind of session: pick another role",
      unknown_role: "The daemon does not know this role: pick another role",
    },
  },
};

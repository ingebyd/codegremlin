// Strings of GUI-033: the status of a sidebar row for screen readers, now that its sign stands on the
// right in the place of «…» and is hidden under it on hover. Spread into ru.ts and en.ts.

export const gui033Ru = {
  sidebarRow: {
    /** Name of a row's button: its title (with the chip count) and its status. */
    label: "{{label}}, {{status}}",
    statuses: {
      queued: "в очереди",
      running: "работает",
      waiting: "ждёт ответа",
      done: "готово",
      error: "ошибка",
      stopped: "остановлено",
    },
  },
};

export const gui033En = {
  sidebarRow: {
    label: "{{label}}, {{status}}",
    statuses: {
      queued: "queued",
      running: "running",
      waiting: "waiting for you",
      done: "done",
      error: "error",
      stopped: "stopped",
    },
  },
};

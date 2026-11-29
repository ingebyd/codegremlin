// Strings of CHAT-101: the files one turn changed (DESIGN-SPEC 5.5 element 05). Spread into ru.ts and en.ts under a
// key of its own; the count is `changes.files` of PANEL-093.

export const chat101Ru = {
  turnChanges: {
    /** The block's accessible name. */
    label: "Изменения хода",
    /** Opens the «Изменения» tab. */
    diff: "Дифф",
    /** In the «Изменения» tab: the clicked file has no diff against the base now. */
    notInChanges: "{{path}} сейчас не отличается от базы: изменения уже в коммите или отменены",
    /** A file's hint, by its status. */
    status: {
      added: "{{path}}: новый файл",
      modified: "{{path}}: изменён",
      deleted: "{{path}}: удалён",
    },
  },
};

export const chat101En: typeof chat101Ru = {
  turnChanges: {
    label: "Changes of the turn",
    diff: "Diff",
    notInChanges: "{{path}} does not differ from the base now: its changes were committed or reverted",
    status: {
      added: "{{path}}: new file",
      modified: "{{path}}: modified",
      deleted: "{{path}}: deleted",
    },
  },
};

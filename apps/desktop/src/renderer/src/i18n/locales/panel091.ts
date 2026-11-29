// Strings of PANEL-091: the «Инструменты» block of the right panel (DESIGN-SPEC 8.1). Spread into ru.ts and
// en.ts under a key of its own. `n` is the count formatted for the language, `count` picks the plural form.

export const panel091Ru = {
  toolsBlock: {
    title: "Инструменты",
    calls_one: "{{n}} вызов",
    calls_few: "{{n}} вызова",
    calls_many: "{{n}} вызовов",
    calls_other: "{{n}} вызова",
  },
};

export const panel091En: typeof panel091Ru = {
  toolsBlock: {
    title: "Tools",
    calls_one: "{{n}} call",
    calls_few: "{{n}} calls",
    calls_many: "{{n}} calls",
    calls_other: "{{n}} calls",
  },
};

// Names of background subagents (CHIP-217): short playful Russian words, one per subagent, never twice in a session.

/** The names, in no order. A session that used them all goes on with numbered ones («Шмыг 2»). */
export const SUBAGENT_NAMES: readonly string[] = [
  "Пыхтелка",
  "Шмыг",
  "Шуршик",
  "Бурчалка",
  "Топотун",
  "Шустрик",
  "Нюхач",
  "Копуша",
  "Ворчун",
  "Хрумка",
  "Мурчалка",
  "Шебуршун",
  "Бубука",
  "Фырчик",
  "Пискля",
  "Трещотка",
  "Юла",
  "Шишка",
  "Кнопка",
  "Попрыгун",
  "Сопелка",
  "Тихоня",
  "Егоза",
  "Чижик",
  "Бормотун",
  "Зевака",
  "Скрипун",
  "Хлопотун",
  "Глазастик",
  "Пушок",
];

/**
 * A name not in `used` (compared without case), picked at random among the free ones: the plain names first, then the
 * same names with a number from 2 up. `random` returns a number in [0, 1), like `Math.random`.
 */
export function pickSubagentName(used: Iterable<string>, random: () => number = Math.random): string {
  const taken = new Set([...used].map((n) => n.toLowerCase()));
  for (let round = 1; ; round++) {
    const free = SUBAGENT_NAMES.map((n) => (round === 1 ? n : `${n} ${round}`)).filter((n) => !taken.has(n.toLowerCase()));
    if (free.length > 0) return free[Math.min(free.length - 1, Math.floor(random() * free.length))]!;
  }
}

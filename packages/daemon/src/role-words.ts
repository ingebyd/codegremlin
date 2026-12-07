// A role from the user's words (ROLE-204, SPEC 6.18): before a turn starts, the daemon reads the user's message for an
// explicit ask for another role's work, as tool groups turn on from words (TOOL-173). A narrow set of phrases, Russian
// and English, that a test can check; no model call. A message that asks for the work of two roles («сделай ревью и
// поправь») gives none: the turn stays in its role.
import type { RoleId } from "./protocol.ts";
import { words } from "./tool-groups.ts";

/** Up to two words between a verb and its object («проверь, пожалуйста, этот PR»). */
const GAP = String.raw`(?:[\p{L}\p{N}-]+,?\s+){0,2}?`;

/**
 * Where an English verb is a request (codex round 1): the start of the message or of a sentence, after «please», «can
 * you», «and», «then», «now», «let's». Not «How do I write a spec?», not «I will review the PR».
 */
const ASK = String.raw`(?:^\s*|[.!?;:]\s+|\n\s*|\bplease,? |\b(?:can|could|would|will) you (?:please )?|\bthen |\bnow |\blet['’]?s )`;
/** `ASK` as it stands in a compiled phrase (`words` rewrites its `\b` the same way there). */
const ASK_SOURCE = words(ASK).source;

/**
 * The phrases per role. Only the imperative of a request («сделай ревью», «review this PR»), with the verb forms and
 * objects listed (codex round 1: no open ending that takes «отревьюил» or «дифференциальное»), never a noun alone
 * («план на сегодня», «the review said»), so talk about the work does not switch.
 */
const ASKED: readonly { role: RoleId; re: RegExp }[] = [
  {
    role: "reviewer",
    re: words(
      [
        String.raw`\b(?:сделай|сделайте|проведи|проведите|давай),?\s+${GAP}(?:код-?ревью|ревью|review)\b`,
        String.raw`\b(?:отревьюй|отревьюйте|ревьюни|ревьюните)\b`,
        String.raw`^\s*(?:код-?)?ревью\b`,
        String.raw`\b(?:проверь|проверьте|посмотри|посмотрите),?\s+${GAP}(?:pr|пр|пулл?-?реквест(?:а|ы)?|mr|мерж-?реквест(?:а|ы)?|pull request|merge request|диф|дифф|дифы|диффы)\b`,
        String.raw`${ASK}(?:review\b|do (?:a |the )?(?:code )?review\b|(?:run|perform|make) (?:a |the )?code review\b|give me (?:a )?(?:code )?review\b|check (?:this|the|my|our) (?:pr|pull request|mr|merge request|diff)\b)`,
      ].join("|"),
      "giu",
    ),
  },
  {
    role: "pm",
    re: words(
      [
        String.raw`\b(?:спланируй|спланируйте)\b`,
        String.raw`\b(?:составь|составьте|напиши|напишите|распиши|распишите|подготовь|подготовьте),?\s+${GAP}(?:план|требования|спек|спеку|спецификацию|техзадание|тз|prd)\b`,
        String.raw`\b(?:разбей|разбейте|разложи|разложите|раздели|разделите)\s+(?:[\p{L}\p{N}-]+\s+){0,3}?на\s+(?:\p{L}+\s+)?(?:задачи|подзадачи|тикеты|этапы)\b`,
        String.raw`${ASK}(?:plan (?:out|the|this|a|how|our)\b|(?:make|create|write|draft|prepare) (?:a |an |the )?(?:\w+ )?(?:plan|requirements|spec|specification|prd)\b|break (?:it |this |that |the \w+ |\w+ )?(?:down )?into (?:\w+ )?(?:tasks|subtasks|tickets|issues|steps)\b)`,
      ].join("|"),
      "giu",
    ),
  },
  {
    role: "designer",
    re: words(
      [
        String.raw`\b(?:нарисуй|нарисуйте|набросай|набросайте),?\s+${GAP}(?:экран|экраны|макет|макеты|мокап|мокапы|прототип|интерфейс|страницу|страницы|ui|wireframe)\b`,
        String.raw`\b(?:сделай|сделайте),?\s+${GAP}(?:макет|макеты|мокап|мокапы|прототип|wireframe)\b`,
        String.raw`${ASK}(?:(?:draw|sketch) (?:\w+ ){0,2}?(?:screens?|mock-?ups?|wireframes?|ui|pages?|layouts?|prototypes?)\b|(?:make|create|design) (?:a |an |the )?(?:\w+ )?(?:mock-?ups?|wireframes?|prototypes?)\b|mock up\b)`,
      ].join("|"),
      "giu",
    ),
  },
  {
    // The ask for code work: met by a stricter role (Ревьюер, PM), it asks the user before the turn.
    role: "coder",
    re: words(
      [
        String.raw`\b(?:поправь|поправьте|исправь|исправьте|почини|почините|пофикси|пофиксите|реализуй|реализуйте|закодь)\b`,
        String.raw`\b(?:внеси|внесите)\s+(?:\p{L}+\s+)?(?:правки|правку|изменения)\b`,
        String.raw`\b(?:напиши|напишите|допиши|допишите),?\s+${GAP}код\b`,
        String.raw`${ASK}(?:fix (?:it|this|that|them|these|those|the|my|all)\b|implement\b|write (?:the |some )?code\b|(?:make|apply) the (?:changes|fix|fixes)\b)`,
      ].join("|"),
      "giu",
    ),
  },
];

/**
 * More words that name a role's work as a second command, beside its phrases (REL-206): a bare «fix» after «and» or
 * «then», whatever its object («Review this PR and fix any errors»).
 */
const ALSO_NAMED: Partial<Record<RoleId, string>> = {
  // Not a branch or a path: «main and fix/login» (codex round 1); not the noun: «the cause and fix for it» (round 2).
  coder: String.raw`\b(?:and|then),?\s+(?:also\s+|then\s+)?(?:please\s+)?fix\b(?![/\\]|[-.][\p{L}\p{N}]|\s+(?:for|of|is|was)\b)`,
};

/**
 * The same phrases anywhere, an English verb not only as a request (codex round 2): a message that asks for one role's
 * work and names another's («review my code and fix it», «Review this PR, I will fix it») is not a clear ask. The verb
 * still starts a word (REL-206): «preview» never names a review.
 */
const MENTIONED: readonly { role: RoleId; re: RegExp }[] = ASKED.map(({ role, re }) => {
  const source = re.source.replaceAll(ASK_SOURCE, String.raw`(?<![\p{L}\p{N}_])`);
  const also = ALSO_NAMED[role];
  return { role, re: new RegExp(also ? `${source}|${words(also).source}` : source, re.flags) };
});

/** A no inside the phrase, between the verb and its object (codex round 2): «напиши не план, а ответ». */
const NO_INSIDE = words(String.raw`\b(?:не|not|no)\b`);

/** A no right before the phrase: «не», «без», «don't» (either apostrophe), «do not», «no need to», «without», «never». */
const NEGATED = words(String.raw`(?:\bне|\bбез|\bdon['’]?t|\bdo not|\bno need to|\bwithout|\bnever)\s+(?:[\p{L}-]+\s+)?$`);

/** A Markdown code fence: three or more backticks or tildes (codex round 1: «~~~» too), an info string after it. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
/** A closing fence: nothing but spaces after it (codex round 2: «```js» inside a block does not close it). */
const CLOSING = /^\s{0,3}(`{3,}|~{3,})\s*$/;

/**
 * What of the message the phrases read: its own words, not pasted material. Fenced code (closed by a fence of the same
 * kind, at least as long), quoted lines («> ...») and links go (a link's path may hold any word).
 */
function ownWords(text: string): string {
  const out: string[] = [];
  let open: string | null = null;
  for (const line of text.split("\n")) {
    if (open !== null) {
      const close = CLOSING.exec(line)?.[1];
      if (close && close[0] === open[0] && close.length >= open.length) open = null;
      continue;
    }
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      open = fence;
      continue;
    }
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  // A Markdown link keeps its text, not its address, relative ones too (codex round 2): «[раздел](docs/поправь.md)».
  const linked = out.join("\n").replace(/\]\([^)\s]*(?:\s+"[^"]*")?\)/g, "]");
  // Words in paired quotes or in backticks are cited, not asked (REL-206): «Переведи "сделай ревью PR"». Before the
  // addresses go, so an address never takes a closing quote with it (codex round 1).
  return linked.replace(QUOTED, " ").replace(/\b(?:https?|ftp):\/\/\S+/gi, " ");
}

/**
 * Text in paired quotes («», “”, „“; "" within a paragraph; '' and ‘’ on one line, an apostrophe inside a word kept
 * inside) or in inline code: a run of backticks to the next run of the same length within a paragraph, shorter runs
 * inside (codex rounds 1, 2).
 */
const QUOTED = new RegExp(
  [
    "«[^«»]*»",
    "“[^“”]*”",
    "„[^„“”]*[“”]",
    '"(?:[^"\\n]|\\n(?!\\s*\\n))*"',
    "(?<![\\p{L}\\p{N}])'(?:[^'\\n]|(?<=\\p{L})'(?=\\p{L}))*'(?![\\p{L}\\p{N}])",
    "(?<![\\p{L}\\p{N}])‘(?:[^‘’\\n]|(?<=\\p{L})’(?=\\p{L}))*’(?![\\p{L}\\p{N}])",
    "(?<!`)(`+)(?!`)(?:[^\\n]|\\n(?!\\s*\\n))*?(?<!`)\\1(?!`)",
  ].join("|"),
  "gu",
);

/** The roles of `phrases` in a message (its own words), each with the first words that matched; not one with a no. */
function rolesOf(own: string, phrases: readonly { role: RoleId; re: RegExp }[]): Map<RoleId, string> {
  const found = new Map<RoleId, string>();
  for (const { role, re } of phrases) {
    for (const m of own.matchAll(re)) {
      const before = own.slice(Math.max(0, m.index - 30), m.index);
      if (NEGATED.test(before) || NO_INSIDE.test(m[0])) continue;
      if (!found.has(role)) found.set(role, m[0].trim());
    }
  }
  return found;
}

/**
 * The role the user's messages of a turn ask for and the words that asked; null for none or for the work of two roles.
 * Each message is read on its own (codex round 1): a request at the start of the second one is still at a start.
 */
export function roleFromMessages(texts: readonly string[]): { role: RoleId; phrase: string } | null {
  const asked = new Map<RoleId, string>();
  const named = new Set<RoleId>();
  for (const text of texts) {
    const own = ownWords(text);
    for (const [role, phrase] of rolesOf(own, ASKED)) if (!asked.has(role)) asked.set(role, phrase);
    for (const role of rolesOf(own, MENTIONED).keys()) named.add(role);
  }
  if (asked.size !== 1) return null;
  const [[role, phrase]] = [...asked];
  // Another role's work named too, as a request or not: not a clear ask.
  if ([...named].some((r) => r !== role)) return null;
  return { role: role!, phrase: phrase! };
}

/** The role one message asks for (`roleFromMessages` of it alone). */
export function roleFromWords(text: string): { role: RoleId; phrase: string } | null {
  return roleFromMessages([text]);
}

// The daemon's chapter check of a chat (POLISH-124, DESIGN-SPEC 8.1 «Главы»): after a finished turn in which the
// model did not call `chapter`, one short request to the session's model asks whether the turn opened a new topic.
// Its answer is `NEW: <title>` or `SAME`; anything else sets no chapter.
import type { Context } from "@mariozechner/pi-ai";
import { checkChapterTitle } from "./tools/chapter.ts";

/** How long the check may take; after it nothing is set. */
export const CHAPTER_CHECK_TIMEOUT_MS = 15_000;
/** Reply length of the check: `NEW:` and a title of a few words. */
export const CHAPTER_CHECK_MAX_TOKENS = 64;
/** How much of the user's question and of the answer's start the model gets (characters). */
const QUESTION_CHARS = 1500;
const ANSWER_CHARS = 600;
/** Longest title the answer may give, in words (the prompt asks for 2-5). */
const TITLE_MAX_WORDS = 8;

const cut = (text: string, max: number): string => {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
};

/** The request: the current chapter (`undefined`: none yet), the turn's last question and the start of its answer. */
export function chapterCheckContext(current: string | undefined, question: string, answer: string): Context {
  const now = current
    ? `The current chapter is «${current}». If the question continues it, reply SAME.`
    : "There are no chapters yet: this question opens chapter 1.";
  return {
    systemPrompt:
      "You split a chat into chapters by topic, like a table of contents. " +
      `${now} If the question opens a new topic (a new period, a new subject, or a question of another kind), ` +
      "reply NEW: and a title of 2 to 5 words in the language of the chat, for example `NEW: The Middle Ages` or " +
      "`NEW: Python decorators`. Reply with exactly one line: `NEW: <title>` or `SAME`, nothing else.",
    messages: [
      {
        role: "user",
        content: `Question:\n${cut(question, QUESTION_CHARS)}\n\nStart of the answer:\n${cut(answer, ANSWER_CHARS)}`,
        timestamp: Date.now(),
      },
    ],
  };
}

/** Text without the markdown marks that wrap it whole (`**x**`, `` `x` ``); marks inside (`__init__`) stay. */
function unwrap(text: string): string {
  let t = text.trim();
  for (;;) {
    const m = /^(\*\*|\*|`)([\s\S]+)\1$/.exec(t);
    if (!m) return t;
    t = m[2]!.trim();
  }
}

/**
 * The title in the check's answer: `NEW: <title>` (its first line, without thinking tags, markdown marks, quotes and
 * a closing period) gives the title as `chapter` would keep it. `SAME`, an empty or malformed answer, or a title the
 * `chapter` tool would refuse: `null`.
 */
export function parseChapterCheck(answer: string): string | null {
  const text = answer.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "");
  // Exactly one line: a second one (`NEW: X` then `SAME`) is not a clear answer.
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length !== 1) return null;
  const line = lines[0]!.trim();
  const m = /^NEW\s*:\s*(.+)$/i.exec(unwrap(line));
  if (!m) return null;
  const title = unwrap(m[1]!)
    .replace(/[.。]+$/, "")
    .replace(/^["'«“„<]+|["'»”>]+$/g, "")
    .replace(/[.。]+$/, "")
    .trim();
  if (!title || title.split(/\s+/).length > TITLE_MAX_WORDS) return null;
  try {
    return checkChapterTitle(title);
  } catch {
    return null;
  }
}

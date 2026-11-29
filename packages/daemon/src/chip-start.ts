// A chip the user starts by hand from text selected in a session (POLISH-080, SPEC 5.2): its brief
// from the user's text and the quote, and its title from a short request to the parent's model.
import type { Context } from "@mariozechner/pi-ai";

/** How long the title request may take before the chip is named after its first words. */
export const CHIP_TITLE_TIMEOUT_MS = 15_000;
/** Reply length of the title request: a few words, with room for a short thinking preamble. */
export const CHIP_TITLE_MAX_TOKENS = 256;
/** Words a fallback title takes from the text (or the quote). */
const FALLBACK_WORDS = 6;
/** Longest title the model's answer may give (longer is not a title: the fallback is used). */
const TITLE_MAX_WORDS = 12;

/**
 * The note that stands for the user's text when they sent only the quote. Model-facing, so English: the chip
 * does not see the parent's conversation, so it is told where the text came from.
 */
export const QUOTE_ONLY_NOTE = "Context from the user: text they selected in another session.";

/** The selected text as the client sent it, cleaned: no trailing spaces, no empty lines around it. */
export function cleanQuote(quote: string): string {
  return quote
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

/**
 * The chip's first message: the quote as a markdown quote (`> ` lines), an empty line, then the user's text,
 * the same shape as a reply to selected text (POLISH-079), so the GUI shows the quote as a block. Without a
 * text, the note says the quote is context from the user. Without a quote, the text alone.
 */
export function chipBrief(quote: string, text: string): string {
  const q = cleanQuote(quote);
  const body = text.trim();
  // A quote of spaces alone (non-breaking ones too) is no quote.
  if (!q.trim()) return body;
  const quoted = q
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
  return `${quoted}\n\n${body || QUOTE_ONLY_NOTE}`;
}

/** The first words of the text, else of the quote: the title when the model gives none. */
export function fallbackChipTitle(quote: string, text: string): string {
  const source = text.trim() || cleanQuote(quote);
  const words = source.split(/\s+/).filter(Boolean);
  const head = words.slice(0, FALLBACK_WORDS).join(" ");
  return words.length > FALLBACK_WORDS ? `${head}...` : head;
}

/** The request that asks the parent's model for a title: no tools, the brief as the only message. */
export function chipTitleContext(brief: string): Context {
  return {
    systemPrompt:
      "You name background tasks. Reply with a short title for the task below: 2 to 6 words, in the language of the task, " +
      "no quotes, no punctuation at the end, nothing else.",
    messages: [{ role: "user", content: `Task:\n\n${brief}`, timestamp: Date.now() }],
  };
}

/**
 * The title in the model's answer: its first line without thinking tags, a `Title:` label, quotes, markdown
 * marks and a closing period. Empty when the answer is no title (nothing, or a sentence too long for one).
 */
export function cleanChipTitle(answer: string): string {
  const text = answer.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "");
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? "";
  const title = line
    .replace(/^(title|название)\s*:\s*/i, "")
    .replace(/[.。]+$/, "")
    .replace(/^[#*_`\s]+|[*_`\s]+$/g, "")
    .replace(/^["'«“„]+|["'»”]+$/g, "")
    .replace(/[.。]+$/, "")
    .trim();
  if (!title || title.split(/\s+/).length > TITLE_MAX_WORDS) return "";
  return title;
}

// The quote of a reply to selected text (POLISH-079): the selection goes into the message as a markdown
// quote (`> ` lines), then an empty line, then the user's text. The user bubble shows such a leading
// quote as a quote block again.

/** The selected text, cleaned: trailing spaces off each line, no empty lines around it, runs of empty lines as one. */
export function cleanQuote(selected: string): string {
  return selected
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t ]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

/** One message: every line of the quote after `> ` (an empty one as `>`), an empty line, the text. */
export function replyMessage(quote: string, text: string): string {
  const quoted = cleanQuote(quote)
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
  return `${quoted}\n\n${text.trim()}`;
}

/**
 * A user message that opens with a markdown quote: the quote (without `>`) and the rest. Null when the
 * message has no leading quote or nothing after it, so a message of a quote alone stays as it was typed.
 */
export function splitQuote(message: string): { quote: string; rest: string } | null {
  const lines = message.split("\n");
  let i = 0;
  while (i < lines.length && /^>( |$)/.test(lines[i]!)) i++;
  if (i === 0) return null;
  const rest = lines.slice(i).join("\n").replace(/^\n+/, "");
  if (rest.trim() === "") return null;
  const quote = lines
    .slice(0, i)
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n");
  return { quote, rest };
}

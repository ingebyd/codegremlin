// The recap line of a sidebar row as plain text (POLISH-081): the daemon's recap is the model's
// words and often carries markdown («**AutoService SaaS**», `code`, headings, links, lists). The row
// shows one line, so the marks go and line breaks become spaces; the words stay as they are.

/** `md` without markdown marks, on one line. Text that is not markdown comes back unchanged (spaces collapsed). */
export function plainText(md: string): string {
  let s = md.replace(/\r\n?/g, "\n");
  // Code is kept as it is, away from the rules below: `x**2` must not lose its stars.
  const codes: string[] = [];
  // Fenced code: the fence lines go, the code stays. An unclosed fence runs to the end, as in Markdown.
  s = s.replace(/^[ \t]*(```|~~~)[^\n]*\n?([\s\S]*?)(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, (_, _fence: string, code: string) => {
    codes.push(code.trim());
    return `\u0000${codes.length - 1}\u0000`;
  });
  // Inline code: the text between the backticks as it is.
  s = s.replace(/(`+)([^`\n]+)\1/g, (_, _ticks: string, code: string) => {
    codes.push(code.trim());
    return `\u0000${codes.length - 1}\u0000`;
  });
  // Escaped marks («\\*»): the mark itself, kept away from the rules below.
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!~>|])/g, (_, c: string) => `\u0001${c.charCodeAt(0)}\u0001`);
  // Images and links: their text; reference links too. Autolinks: the address.
  s = s.replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");
  s = s.replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1");
  s = s.replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, "$1");
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1");
  // Line starts: headings, quotes, list markers, task boxes, horizontal rules.
  s = s.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "");
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm, "$1");
  s = s.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
  s = s.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");
  // Emphasis and strikethrough: `**b**`, `__b__`, `*i*`, `_i_` (underscores not inside a word), `~~s~~`.
  s = s.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "$1");
  // Underscores never mark emphasis inside a word (CommonMark): `api__v2__handler` stays.
  s = s.replace(/(^|[^\p{L}\p{N}_])__(?=[^\s_])([^\n]*?[^\s_])__(?![\p{L}\p{N}_])/gu, "$1$2");
  s = s.replace(/~~(?=\S)([^\n]*?\S)~~/g, "$1");
  s = s.replace(/\*([^\s*](?:[^\n*]*?[^\s*])?)\*/g, "$1");
  s = s.replace(/(^|[^\p{L}\p{N}_])_([^\s_](?:[^\n_]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu, "$1$2");
  s = s.replace(/\u0001(\d+)\u0001/g, (_, c: string) => String.fromCharCode(Number(c)));
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)] ?? "");
  return s.replace(/\s+/g, " ").trim();
}

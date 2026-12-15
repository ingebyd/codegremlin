import { readFile } from "node:fs/promises";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { lintAfterWrite } from "../html-lint.ts";
import type { HtmlLintSummary } from "../html-lint.ts";
import { platform } from "../platform/index.ts";
import { fileOp, fullPathsNote, statFile, textResult, toolPath, throwIfAborted, withFileLock, type ToolOptions } from "./common.ts";

const parameters = Type.Object({
  path: Type.String({ description: "File path" }),
  old: Type.String({ description: "Exact text to replace, must be unique in the file" }),
  new: Type.String({ description: "Replacement text" }),
});

export type EditMatch = "exact" | "fuzzy";

export interface EditDetails {
  path: string;
  match: EditMatch;
  /** 1-based line where the replaced text started. */
  line: number;
  /** A `.html` file with design findings after the edit (DES-143); absent when clean or not HTML. */
  lint?: HtmlLintSummary;
}

export interface EditResult {
  content: string;
  match: EditMatch;
  line: number;
}

/**
 * Replace the single occurrence of `oldText` in `content` (SPEC 6.3).
 * 1. Exact search.
 * 2. Otherwise line by line, ignoring indentation and runs of whitespace.
 * Throws when there is no match or more than one. `read` shows no line endings, so in a file with CRLF both searches ignore
 * them, and every line the edit does not change keeps its own.
 */
export function applyEdit(content: string, oldText: string, newText: string): EditResult {
  if (oldText.length === 0) throw new Error("old must not be empty");
  if (oldText === newText) throw new Error("old and new are identical, nothing to change");

  if (content.includes("\r\n") && lfOnly(oldText) !== lfOnly(newText)) {
    const flat = lfOnly(content);
    const wanted = lfOnly(oldText);
    const found = findAll(flat, wanted);
    if (found.length > 1) throw ambiguous(found.length);
    if (found.length === 0) return applyFuzzy(content, oldText, newText);
    const at = found[0]!;
    const begin = withBreaks(content, at);
    const end = withBreaks(content, at + wanted.length);
    return { content: replaceKeepingBreaks(content, begin, end, newText), match: "exact", line: lineAt(flat, at) };
  }

  const exact = findAll(content, oldText);
  if (exact.length > 1) throw ambiguous(exact.length);
  if (exact.length === 1) {
    const at = exact[0]!;
    // Only the line endings differ between old and new here, or the file has no CRLF.
    const crlfOnly = content.includes("\r\n") && !/(^|[^\r])\n/.test(content);
    const replacement = crlfOnly ? newText.replace(/\r?\n/g, "\r\n") : newText;
    return {
      content: content.slice(0, at) + replacement + content.slice(at + oldText.length),
      match: "exact",
      line: lineAt(content, at),
    };
  }
  return applyFuzzy(content, oldText, newText);
}

const lfOnly = (text: string) => text.replace(/\r\n/g, "\n");

/** The index in `content` of index `at` in `lfOnly(content)`. */
function withBreaks(content: string, at: number): number {
  let index = at;
  for (let i = content.indexOf("\r\n"); i !== -1 && i < index; i = content.indexOf("\r\n", i + 2)) index++;
  return index;
}

/**
 * `content` with `begin`..`end` replaced by `text`. In a file with both kinds of line ends every line `text` repeats
 * keeps its own, a changed line that of the line it replaces, and a line added ends as the one after it.
 */
function replaceKeepingBreaks(content: string, begin: number, end: number, text: string): string {
  const region = content.slice(begin, end);
  const before = lfOnly(region).split("\n");
  const after = lfOnly(text).split("\n");
  /** The line breaks of the region: the one after line i of `before`. */
  const breaks = region.match(/\r?\n/g) ?? [];
  let lineEnd = content.indexOf("\n", end);
  if (lineEnd === -1) lineEnd = content.lastIndexOf("\n");
  // What follows the region ends like this: for lines added at its end.
  let next = content[lineEnd - 1] === "\r" ? "\r\n" : "\n";
  const pairs = pairLines(before, after);
  const ends: string[] = [];
  for (let j = after.length - 2; j >= 0; j--) ends[j] = next = breaks[pairs[j]!] ?? next;
  // The region's last line ends after it: a line kept from the middle brings its own end there.
  const rest = content.slice(end);
  const own = breaks[pairs[after.length - 1]!];
  const tail = own ? rest.replace(/^\r?\n/, own) : rest;
  return content.slice(0, begin) + after.map((line, j) => line + (ends[j] ?? "")).join("") + tail;
}

/** Cells of the table `pairLines` fills at most; larger changes are paired in order. */
const MAX_PAIR_CELLS = 4_000_000;

/** For each line of `after` the line of `before` it is, or the one it replaces; -1: added. */
function pairLines(before: string[], after: string[]): number[] {
  const pairs = after.map(() => -1);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) pairs[head] = head++;
  let b = before.length;
  let a = after.length;
  while (b > head && a > head && before[b - 1] === after[a - 1]) pairs[--a] = --b;
  const n = b - head;
  const m = a - head;
  if (n * m <= MAX_PAIR_CELLS) {
    // The longest common run of lines, from the end.
    const w = m + 1;
    const len = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        len[i * w + j] = before[head + i] === after[head + j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (before[head + i] === after[head + j]) pairs[head + j++] = head + i++;
      else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) i++;
      else j++;
    }
  }
  // Between two repeated lines the changed ones replace the old ones in order.
  let old = 0;
  for (let j = 0; j < after.length; j++) {
    if (pairs[j] !== -1) {
      old = pairs[j]! + 1;
      continue;
    }
    let until = j + 1;
    while (until < after.length && pairs[until] === -1) until++;
    const limit = until < after.length ? pairs[until]! : before.length;
    for (; j < until; j++) if (old < limit) pairs[j] = old++;
    j--;
  }
  return pairs;
}

function applyFuzzy(content: string, oldText: string, newText: string): EditResult {
  // Line i of the file is content[lineStarts[i] .. lineEnd(i)), without its line break.
  const lineStarts = [0];
  for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineEnd = (i: number): number => {
    let end = i + 1 < lineStarts.length ? lineStarts[i + 1]! - 1 : content.length;
    if (content[end - 1] === "\r") end--;
    return end;
  };
  const fileLines = lineStarts.map((s, i) => content.slice(s, lineEnd(i)));
  // After a final line break there is no real line: it must not match a blank line of `old`.
  const matchable = content.endsWith("\n") ? fileLines.slice(0, -1) : fileLines;

  const oldLines = splitLines(oldText);
  // An empty `new` deletes the matched lines instead of leaving a blank one.
  let newLines = newText === "" ? [] : splitLines(newText);
  if (oldLines.every((l) => l.trim() === "")) throw new Error("old contains only whitespace");

  // Blank lines at the edges of `old` are context too: try them first. Models often get
  // them wrong, so on no match retry without them, dropping as many from `new`.
  let match = findFuzzy(matchable, oldLines);
  let matched = oldLines;
  if (match.length === 0) {
    const lead = oldLines.findIndex((l) => l.trim() !== "");
    const trail = oldLines.length - 1 - oldLines.findLastIndex((l) => l.trim() !== "");
    if (lead > 0 || trail > 0) {
      matched = oldLines.slice(lead, oldLines.length - trail);
      match = findFuzzy(matchable, matched);
      newLines = dropBlankEdges(newLines, lead, trail);
    }
  }
  if (match.length === 0) {
    throw new Error("old text not found. Read the file and copy the exact lines to replace.");
  }
  if (match.length > 1) throw ambiguous(match.length);

  const first = match[0]!;
  const last = first + matched.length - 1;
  const anchor = matched.findIndex((l) => l.trim() !== "");
  const reindented = reindent(newLines, indentOf(matched[anchor]!), indentOf(fileLines[first + anchor]!));

  // Splice into the original text so line endings elsewhere stay untouched.
  let begin = lineStarts[first]!;
  let end = lineEnd(last);
  if (reindented.length === 0) {
    // Delete whole lines, including one line break.
    if (last + 1 < lineStarts.length) end = lineStarts[last + 1]!;
    else if (first > 0) begin = lineEnd(first - 1);
  }
  // The line break after a line, or null for a last line without one.
  const breakAfter = (i: number): string | null => {
    const at = lineEnd(i);
    if (content.startsWith("\r\n", at)) return "\r\n";
    return content[at] === "\n" ? "\n" : null;
  };
  // The matched line's own break; for a last line without one, the break of the line before it.
  const eol = breakAfter(first) ?? (first > 0 ? breakAfter(first - 1) : null) ?? "\n";
  let replacement = reindented.join(eol);
  // `new` asks for a final line break where the file had none.
  if (reindented.length > 0 && newText.endsWith("\n") && end === content.length) replacement += eol;
  return {
    content: content.includes("\r\n") ? replaceKeepingBreaks(content, begin, end, replacement) : content.slice(0, begin) + replacement + content.slice(end),
    match: "fuzzy",
    line: first + 1,
  };
}

/** Start indexes of every place where `wanted` matches `fileLines` ignoring whitespace. */
function findFuzzy(fileLines: string[], wanted: string[]): number[] {
  const norm = wanted.map(normalize);
  const starts: number[] = [];
  for (let i = 0; i + norm.length <= fileLines.length; i++) {
    if (norm.every((w, j) => normalize(fileLines[i + j]!) === w)) starts.push(i);
  }
  return starts;
}

function dropBlankEdges(lines: string[], lead: number, trail: number): string[] {
  let from = 0;
  let to = lines.length;
  while (from < lead && from < to && lines[from]!.trim() === "") from++;
  while (lines.length - to < trail && to > from && lines[to - 1]!.trim() === "") to--;
  return lines.slice(from, to);
}

/**
 * The model often gets the base indentation wrong. When `new` starts at the same (wrong)
 * indentation the model used in `old`, shift every line of `new` by the difference to the
 * indentation actually found in the file, keeping relative nesting (dedented lines included).
 * When `new` already uses another base indentation, trust it.
 */
function reindent(lines: string[], from: string, to: string): string[] {
  if (from === to) return lines;
  const first = lines.find((line) => line.trim() !== "");
  if (first === undefined || indentOf(first) !== from) return lines;
  const shift = (line: string): string => {
    if (to.startsWith(from)) return to.slice(from.length) + line; // file is deeper
    if (from.startsWith(to)) {
      // File is shallower: remove the extra indentation where the line has it.
      const extra = from.length - to.length;
      const indent = indentOf(line);
      return line.slice(Math.min(extra, indent.length));
    }
    // Mixed tabs and spaces: swap the base prefix where it is present.
    return line.startsWith(from) ? to + line.slice(from.length) : line;
  };
  return lines.map((line) => (line.trim() === "" ? line : shift(line)));
}

function splitLines(text: string): string[] {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function normalize(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function indentOf(line: string): string {
  return /^\s*/.exec(line)![0];
}

function findAll(haystack: string, needle: string): number[] {
  const found: number[] = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) found.push(i);
  return found;
}

function lineAt(content: string, index: number): number {
  let line = 1;
  for (let i = content.indexOf("\n"); i !== -1 && i < index; i = content.indexOf("\n", i + 1)) line++;
  return line;
}

function ambiguous(count: number): Error {
  return new Error(`Found ${count} matches for old, it must be unique. Add surrounding lines to old.`);
}

export function createEditTool(opts: ToolOptions): AgentTool<typeof parameters, EditDetails> {
  return {
    name: "edit",
    label: "Edit",
    description: `Replace one unique occurrence of old with new in a file. Include enough lines in old to make it unique.${fullPathsNote(opts)}`,
    parameters,
    // A batch may hold several edits of one file: run them one at a time so none is lost.
    executionMode: "sequential",
    async execute(_id, params, signal) {
      throwIfAborted(signal);
      const abs = toolPath(opts, params.path);
      const info = await statFile(abs, params.path);
      if (!info) throw new Error(`File not found: ${params.path}`);
      if (info.isDirectory()) throw new Error(`${params.path} is a directory, not a file`);
      // A FIFO or device would block the read while holding the lock and the run slot.
      if (!info.isFile()) throw new Error(`${params.path} is not a regular file`);

      // Read-modify-write under a per-file lock, so concurrent sessions do not lose edits.
      const { match, line, content } = await withFileLock(abs, async () => {
        // The lock may have been held by another session while this run was stopped.
        throwIfAborted(signal);
        await platform.readable(abs);
        const bytes = await fileOp(params.path, () => readFile(abs));
        let text: string;
        try {
          // ignoreBOM keeps a leading BOM in the text, so it is written back unchanged.
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          // Rewriting would replace every invalid byte in the file, not only the edited part.
          throw new Error(`${params.path} is not valid UTF-8 text; use write or bash to change it`);
        }
        const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
        // `read` shows the BOM as a character of the first line: one copied into `old` and `new` is the file's own.
        const plain = (t: string) => (bom && t.startsWith(bom) ? t.slice(bom.length) : t);
        const result = applyEdit(text.slice(bom.length), plain(params.old), plain(params.new));
        // The lock may have been held by another session while this run was stopped.
        throwIfAborted(signal);
        await fileOp(params.path, () => platform.writeFile(abs, bom + result.content));
        return result;
      }, signal);
      const how = match === "exact" ? "" : " (matched ignoring whitespace)";
      const lint = lintAfterWrite(params.path, content, "edit");
      const details: EditDetails = { path: abs, match, line };
      if (lint) details.lint = lint.summary;
      return textResult(`Edited ${params.path} at line ${line}${how}${lint ? `\n\n${lint.text}` : ""}`, details);
    },
  };
}

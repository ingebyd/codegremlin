// The memory digest of the system prompt (MEM-128, SPEC «Память»): the short part of memory every request carries.
// Code (a project session or a chip): the current project's line of `projects.md` and 2-3 lines about the owner.
// Chat: `owner.md` within a budget taken from the model's window, and the latest chats (date, title, chapters),
// the current one left out. Over a budget the text is cut with a mark that tells the model to shorten the file.
import { estimateText } from "../compaction/core.ts";
import { projectLine } from "./store.ts";

/** Lines about the owner in a code session's prompt. */
export const CODE_OWNER_LINES = 3;
/** Longest owner part of a code session's prompt, characters. */
export const CODE_OWNER_CHARS = 400;
/** Longest project line in a code session's prompt, characters. */
export const CODE_PROJECT_CHARS = 300;
/** Chats in the «Recent chats» list. */
export const RECENT_CHATS = 10;
const RECENT_TITLE_CHARS = 80;
const RECENT_CHAPTER_CHARS = 40;
const RECENT_CHAPTERS = 5;

/** Tokens `owner.md` may take in a chat's prompt: 4% of the window, 200-1500. */
export function ownerBudget(window: number): number {
  return clamp(Math.round(window * 0.04), 200, 1500);
}

/** Tokens the «Recent chats» list may take: 3% of the window, 150-800. */
export function recentBudget(window: number): number {
  return clamp(Math.round(window * 0.03), 150, 800);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();
const cutChars = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, max - 1).trimEnd()}…`);

/** Headings of the owner's short part: «Кратко», «Коротко», «Short», «Summary», «Brief». */
const SHORT_HEADING = /^#{1,6}\s*(кратко|коротко|short|summary|brief)(?![\p{L}\p{N}])/iu;

/**
 * The owner's short part for a code session: the lines of the «Кратко» (or «Summary») section when `owner.md` has
 * one, else its first lines; headings and blank lines skipped, at most 3 lines and `CODE_OWNER_CHARS` in all.
 */
export function ownerShort(owner: string): string[] {
  const lines = owner.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => SHORT_HEADING.test(l.trim()));
  let from = lines;
  if (at !== -1) {
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => /^#{1,6}\s/.test(l.trim()));
    from = end === -1 ? rest : rest.slice(0, end);
  }
  const out: string[] = [];
  let left = CODE_OWNER_CHARS;
  for (const raw of from) {
    const line = oneLine(raw);
    if (!line || /^#{1,6}(\s|$)/.test(line)) continue;
    if (out.length >= CODE_OWNER_LINES || left <= 1) break;
    const kept = cutChars(line, left);
    out.push(kept);
    left -= kept.length;
  }
  return out;
}

export interface CodeDigestInput {
  owner: string;
  projects: string;
  /** The session's project folder (`repoRoot`); "" for a session without one. */
  project: string;
}

/** The memory digest of a code session or a chip. */
export function codeDigest(input: CodeDigestInput): string {
  const out: string[] = [];
  const line = input.project ? projectLine(input.projects, input.project) : undefined;
  if (line) out.push(`This project in projects.md: ${cutChars(line.replace(/^[-*]\s+/, ""), CODE_PROJECT_CHARS)}`);
  else if (input.project) out.push("This project has no line in projects.md yet.");
  const owner = ownerShort(input.owner);
  if (owner.length > 0) out.push("About the owner (owner.md, short part):", ...owner.map((l) => `- ${l.replace(/^[-*]\s+/, "")}`));
  else out.push("owner.md is empty.");
  return out.join("\n");
}

/** A chat for the «Recent chats» list. */
export interface RecentChat {
  title: string;
  /** Last activity, ms since epoch. */
  at: number;
  chapters?: readonly { title: string }[];
}

export interface ChatDigestInput {
  owner: string;
  /** Other chats, any order; the current one is not among them. */
  chats: readonly RecentChat[];
  /** The model's window, tokens. */
  window: number;
}

/** Local date `YYYY-MM-DD`. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** One line of the «Recent chats» list: `- 2026-11-28 «Title»: chapter; chapter`. */
export function recentLine(chat: RecentChat): string {
  const title = cutChars(oneLine(chat.title) || "Untitled", RECENT_TITLE_CHARS);
  const all = (chat.chapters ?? []).map((c) => cutChars(oneLine(c.title), RECENT_CHAPTER_CHARS)).filter(Boolean);
  const shown = all.length > RECENT_CHAPTERS ? ["…", ...all.slice(-RECENT_CHAPTERS)] : all;
  return `- ${localDate(chat.at)} «${title}»${shown.length > 0 ? `: ${shown.join("; ")}` : ""}`;
}

/**
 * `text` within `budget` tokens: whole as it is when it fits; else cut at the last line end that fits (or inside
 * the first line when none does) and `mark` added. Returns the text and whether it was cut.
 */
export function cutToTokens(text: string, budget: number, mark: string): { text: string; cut: boolean } {
  if (estimateText(text) <= budget) return { text, cut: false };
  const room = Math.max(0, budget - estimateText(mark) - 1);
  // The longest prefix within `room`: the estimate grows with every character.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateText(text.slice(0, mid)) <= room) lo = mid;
    else hi = mid - 1;
  }
  let kept = text.slice(0, lo);
  const nl = kept.lastIndexOf("\n");
  if (nl > 0) kept = kept.slice(0, nl);
  return { text: `${kept.trimEnd()}\n${mark}`, cut: true };
}

export const OWNER_CUT_MARK =
  "[owner.md is cut here: it is over its part of the prompt. Shorten it: read it with memory_read and write it whole, shorter, with memory_write mode \"replace\".]";

/**
 * `text` with its Markdown headings `by` levels lower (at most `######`), so `owner.md`'s own `#` and `##` sit under
 * the prompt's `## About the owner` (MEM-129). Lines inside code fences stay as they are.
 */
export function demoteHeadings(text: string, by = 2): string {
  let fence: string | undefined;
  return text
    .split("\n")
    .map((line) => {
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (f) {
        if (fence === undefined) fence = f[1]![0]!.repeat(f[1]!.length);
        else if (f[1]!.startsWith(fence)) fence = undefined;
        return line;
      }
      if (fence !== undefined) return line;
      const h = /^(\s{0,3})(#{1,6})(?=\s|$)/.exec(line);
      return h ? `${h[1]}${"#".repeat(Math.min(6, h[2]!.length + by))}${line.slice(h[0].length)}` : line;
    })
    .join("\n");
}

/** The memory digest of a chat. */
export function chatDigest(input: ChatDigestInput): string {
  const out: string[] = ["## About the owner (owner.md)", ""];
  const owner = demoteHeadings(input.owner.trim());
  out.push(owner ? cutToTokens(owner, ownerBudget(input.window), OWNER_CUT_MARK).text : "owner.md is empty.");
  out.push("", "## Recent chats", "");
  const chats = [...input.chats].sort((a, b) => b.at - a.at).slice(0, RECENT_CHATS);
  if (chats.length === 0) {
    out.push("No earlier chats.");
    return out.join("\n");
  }
  const budget = recentBudget(input.window);
  const notice = (n: number) => `- … ${n} more not shown`;
  const lines: string[] = [];
  for (const [i, chat] of chats.entries()) {
    // Room for the notice stays, unless this is the last chat; a line too long goes without its chapters.
    const reserve = i < chats.length - 1 ? estimateText(`\n${notice(chats.length)}`) : 0;
    const fits = (line: string) => estimateText([...lines, line].join("\n")) + reserve <= budget;
    const line = [recentLine(chat), recentLine({ ...chat, chapters: [] })].find(fits);
    if (!line) break;
    lines.push(line);
  }
  const left = chats.length - lines.length;
  if (left > 0) lines.push(notice(left));
  out.push(...lines);
  return out.join("\n");
}

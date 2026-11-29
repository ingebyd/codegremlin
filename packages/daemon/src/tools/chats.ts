// Search of past chats (MEM-129, SPEC «Память»): `chats_search` finds pieces of other chats by words and meaning,
// `chat_read` reads a chat's messages around one of them. Only chat sessions have them; the current chat is never
// searched. Both are read-only over the daemon's own data, always allowed. Their output is bounded: a few pieces of at
// most 600 characters, a window of messages within a character budget.
import type { AgentMessage, AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { localDate } from "../memory/digest.ts";
import { type ChatIndex, type IndexHit, MAX_SEARCH_HITS, messageText, SEARCH_HITS } from "../memory/chat-index.ts";
import type { ChatHit } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const CHATS_SEARCH_TOOL = "chats_search";
export const CHAT_READ_TOOL = "chat_read";
/** Longest `chats_search` output, characters. */
export const SEARCH_OUTPUT_CHARS = 4000;
/** Longest `chat_read` output, characters. */
export const READ_OUTPUT_CHARS = 6000;
/** Longest message in `chat_read`, characters. */
export const READ_MESSAGE_CHARS = 1500;
/** Messages `chat_read` shows before and after `around`. */
const BEFORE = 3;
const AFTER = 6;
const MAX_QUERY = 500;

/** What the tools need of the session manager. */
export interface ChatsHost {
  readonly chatIndex: ChatIndex;
  /** A chat that is there (not a code session, not being deleted): its title and transcript. */
  chatOf(id: string): { title: string; messages: readonly AgentMessage[]; updatedAt: number } | undefined;
}

const searchParams = Type.Object({
  query: Type.String({ description: "What to look for: words or a short description of the topic" }),
  from: Type.Optional(Type.String({ description: "Earliest date, YYYY-MM-DD" })),
  to: Type.Optional(Type.String({ description: "Latest date, YYYY-MM-DD" })),
});

const readParams = Type.Object({
  id: Type.String({ description: "The chat's id from chats_search" }),
  around: Type.Optional(Type.Number({ description: "Message number from chats_search; absent: from the start" })),
});

/** `YYYY-MM-DD` as local midnight (start) or the day's last millisecond (end); undefined when absent or empty. */
export function parseDay(value: unknown, end: boolean, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim()) : null;
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined;
  if (!m || !d || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) {
    throw new Error(`${CHATS_SEARCH_TOOL}: \`${field}\` must be a date YYYY-MM-DD, got ${JSON.stringify(value)}`);
  }
  // The day's end by the local calendar (a day may be 23 or 25 hours long).
  return end ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1 : d.getTime();
}

const TITLE_CHARS = 80;
/** A title on one line, at most 80 characters. */
const shortTitle = (v: string) => {
  const t = v.replace(/\s+/g, " ").trim() || "Untitled";
  return t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS - 1)}…` : t;
};

function hitBlock(n: number, h: IndexHit): string {
  return `[${n}] ${localDate(h.at)} «${shortTitle(h.title)}» (id ${h.chatId}, message ${h.message}, ${h.role}):\n${h.text}`;
}

export function createChatsSearchTool(host: ChatsHost, currentId: string): AgentTool<typeof searchParams, { chatHits: ChatHit[] }> {
  return {
    name: CHATS_SEARCH_TOOL,
    label: "Search past chats",
    description: "Search your past chats with the user (not this one) by words and meaning. Returns pieces with date, chat title, id and message number.",
    parameters: searchParams,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const query = typeof args.query === "string" ? args.query.trim().slice(0, MAX_QUERY) : "";
      if (!query) throw new Error(`${CHATS_SEARCH_TOOL}: \`query\` is empty`);
      const from = parseDay(args.from, false, "from");
      const to = parseDay(args.to, true, "to");
      // More than shown: a piece of a chat deleted meanwhile is dropped below.
      const found = await host.chatIndex.search(query, { exclude: [currentId], limit: MAX_SEARCH_HITS, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) });
      throwIfAborted(signal);
      const hits: ChatHit[] = [];
      const blocks: string[] = [];
      let used = 0;
      for (const h of found) {
        if (hits.length >= SEARCH_HITS) break;
        const chat = host.chatOf(h.chatId);
        if (!chat || h.chatId === currentId) continue;
        const hit: ChatHit = { ...h, title: chat.title };
        const block = hitBlock(hits.length + 1, hit);
        if (hits.length > 0 && used + block.length > SEARCH_OUTPUT_CHARS) break;
        hits.push(hit);
        blocks.push(block);
        used += block.length + 2;
      }
      const range = from !== undefined || to !== undefined ? ` between ${args.from ? localDate(from!) : "the start"} and ${args.to ? localDate(to!) : "now"}` : "";
      if (hits.length === 0) return textResult(`Nothing found in past chats for «${query}»${range}.`, { chatHits: [] });
      const text = [`Found in past chats${range} (best first):`, ...blocks, `Read more of a chat with ${CHAT_READ_TOOL}(id, around: message).`].join("\n\n");
      return textResult(text, { chatHits: hits });
    },
  };
}

/** The text messages of a transcript with their numbers (1-based, as the index numbers them). */
function textMessages(messages: readonly AgentMessage[]): { n: number; role: string; at?: number; text: string }[] {
  const out: { n: number; role: string; at?: number; text: string }[] = [];
  for (const [i, m] of messages.entries()) {
    const t = messageText(m);
    if (!t) continue;
    const at = (m as { timestamp?: number }).timestamp;
    out.push({ n: i + 1, role: t.role, ...(typeof at === "number" ? { at } : {}), text: t.text });
  }
  return out;
}

const time = (ms: number) => {
  const d = new Date(ms);
  return `${localDate(ms)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export function createChatReadTool(host: ChatsHost, currentId: string): AgentTool<typeof readParams, { chatRead: { chatId: string; title: string } }> {
  return {
    name: CHAT_READ_TOOL,
    label: "Read a past chat",
    description: `Read messages of a past chat by its id, around a message number from ${CHATS_SEARCH_TOOL}.`,
    parameters: readParams,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (id === currentId) throw new Error(`${CHAT_READ_TOOL}: this is the current chat; its messages are already in your context`);
      const chat = id ? host.chatOf(id) : undefined;
      if (!chat) throw new Error(`${CHAT_READ_TOOL}: no chat with id ${JSON.stringify(id)} (it may have been deleted)`);
      const all = textMessages(chat.messages);
      const title = shortTitle(chat.title);
      if (all.length === 0) return textResult(`Chat «${title}» (id ${id}) has no messages.`, { chatRead: { chatId: id, title: chat.title } });
      const around = typeof args.around === "number" && Number.isFinite(args.around) ? Math.round(args.around) : undefined;
      // The message at `around`, or the nearest one with text.
      let at = 0;
      if (around !== undefined) {
        let best = Infinity;
        for (const [i, m] of all.entries()) {
          const d = Math.abs(m.n - around);
          if (d < best) {
            best = d;
            at = i;
          }
        }
      }
      const lineOf = (i: number) => {
        const m = all[i]!;
        const body = m.text.length > READ_MESSAGE_CHARS ? `${m.text.slice(0, READ_MESSAGE_CHARS - 1).trimEnd()}… [cut]` : m.text;
        return `#${m.n} ${m.role}${m.at !== undefined ? ` (${time(m.at)})` : ""}:\n${body}`;
      };
      // The asked message first, then its neighbours (later ones before earlier ones) while they fit: following a
      // «more» hint always shows new messages.
      const picked = new Map<number, string>([[at, lineOf(at)]]);
      let used = picked.get(at)!.length;
      const before = around === undefined ? 0 : BEFORE;
      for (let k = 1; k <= Math.max(before, AFTER); k++) {
        for (const i of [at + k, ...(k <= before ? [at - k] : [])]) {
          if (k > AFTER && i > at) continue;
          if (i < 0 || i >= all.length) continue;
          const line = lineOf(i);
          if (used + line.length + 2 > READ_OUTPUT_CHARS) continue;
          picked.set(i, line);
          used += line.length + 2;
        }
      }
      // Only a run of messages without gaps around `at`.
      let start = at;
      while (picked.has(start - 1)) start--;
      let last = at;
      while (picked.has(last + 1)) last++;
      const lines: string[] = [];
      for (let i = start; i <= last; i++) lines.push(picked.get(i)!);
      const first = all[start]!.n;
      const shownLast = all[last]!.n;
      const more: string[] = [];
      if (start > 0) more.push(`earlier: around ${all[Math.max(0, start - AFTER - 1)]!.n}`);
      if (last < all.length - 1) more.push(`later: around ${all[last + 1]!.n}`);
      const head = `Chat «${title}» (id ${id}), last active ${localDate(chat.updatedAt)}: messages #${first}-#${shownLast} of ${all.at(-1)!.n}.`;
      const tail = more.length > 0 ? `\n\n[More with ${CHAT_READ_TOOL}: ${more.join("; ")}.]` : "";
      return textResult(`${head}\n\n${lines.join("\n\n")}${tail}`, { chatRead: { chatId: id, title: chat.title } });
    },
  };
}

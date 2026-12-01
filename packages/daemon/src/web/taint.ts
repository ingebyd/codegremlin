// Web data in a session's context (WEB-137, SPEC 6.9 layer 3). A session whose context holds text from the web (its
// own `web_search` and `web_fetch` results, or a message from another session that had such text) is tainted: its
// risky calls ask. The taint is the list of what was read (`SessionMeta.webTaint`); it stays while that text is in the
// context and goes when a compaction removed all of it (`deriveTaint` of the new view is empty).
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { MAX_WEB_TAINT, type MessageSource, type PermissionReason, type WebTaintSource } from "../protocol.ts";
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "./tools.ts";
import { isBrowserTool } from "../browser/tools.ts";

/** A user message with the daemon's marks this module reads: who sent it and the web data it carried. */
type MarkedUser = Extract<AgentMessage, { role: "user" }> & { source?: MessageSource; web?: WebTaintSource[] };

/** The frame line `untrusted` puts before web content: the content is in the result. */
const FRAME = /<<<untrusted-web-data [0-9a-f]+ from ([^\s>]+(?: [^\s>]+)*)>>>/;

function sameSource(a: WebTaintSource, b: WebTaintSource): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "fetch" ? a.domain !== (b as typeof a).domain : a.query !== (b as Extract<WebTaintSource, { kind: "search" }>).query) return false;
  return (a.via?.sessionId ?? "") === (b.via?.sessionId ?? "") && (a.via?.kind ?? "") === (b.via?.kind ?? "");
}

/**
 * `list` with `more` added, without repeats, at most `MAX_WEB_TAINT` (the latest kept: the newest read names the card).
 * `undefined` for an empty result.
 */
export function mergeTaint(list: readonly WebTaintSource[] | undefined, more: readonly WebTaintSource[]): WebTaintSource[] | undefined {
  const out: WebTaintSource[] = [];
  for (const x of [...(list ?? []), ...more]) {
    const at = out.findIndex((y) => sameSource(x, y));
    // A repeated read moves to the end: it is the latest.
    if (at >= 0) out.splice(at, 1);
    out.push(x);
  }
  const kept = out.slice(-MAX_WEB_TAINT);
  return kept.length > 0 ? kept : undefined;
}

/** Whether two taint lists say the same, in the same order. */
export function sameTaint(a: readonly WebTaintSource[] | undefined, b: readonly WebTaintSource[] | undefined): boolean {
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  // A renamed sender is a change too (its new title names the card).
  return (a ?? []).every((x, i) => sameSource(x, b![i]!) && x.via?.title === b![i]!.via?.title);
}

/** The reason a tainted session's risky call is asked with: the latest read (`list` not empty). */
export function taintReason(list: readonly WebTaintSource[]): PermissionReason {
  const x = list[list.length - 1]!;
  const params: Record<string, string> = x.kind === "fetch" ? { kind: "fetch", domain: x.domain } : { kind: "search", query: x.query };
  if (x.via) Object.assign(params, { via: x.via.kind, viaId: x.via.sessionId, viaTitle: x.via.title });
  return { code: "web_tainted", params };
}

/** What a message from session `from` (with taint `list`) carries to another session: the same reads, sent by `from`. */
export function forwardTaint(list: readonly WebTaintSource[] | undefined, via: MessageSource): WebTaintSource[] | undefined {
  if (!list || list.length === 0) return undefined;
  const out = mergeTaint(
    undefined,
    list.map((x) => ({ ...(x.kind === "fetch" ? { kind: "fetch" as const, domain: x.domain } : { kind: "search" as const, query: x.query }), via: { ...via } })),
  );
  return out;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : "")).join("\n");
}

/**
 * The web reads whose text is in `messages` (a model's view): results of `web_search` and `web_fetch` with web content
 * in them (the frame of `untrusted`), and the marks of messages from other sessions. Oldest first, without repeats.
 */
export function deriveTaint(messages: readonly AgentMessage[]): WebTaintSource[] | undefined {
  const found: WebTaintSource[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const web = (m as MarkedUser).web;
      if (Array.isArray(web)) found.push(...web.filter(isTaintSource));
      continue;
    }
    if (m.role !== "toolResult") continue;
    // A result that carried another session's text with web data (`list_tasks`): its details say what.
    const carried = (m.details as { web?: unknown } | undefined)?.web;
    if (Array.isArray(carried)) found.push(...carried.filter(isTaintSource));
    const browser = isBrowserTool(m.toolName);
    if (m.toolName !== WEB_FETCH_TOOL && m.toolName !== WEB_SEARCH_TOOL && !browser) continue;
    const text = textOf(m.content);
    const frame = FRAME.exec(text);
    if (!frame) continue;
    if (browser) {
      // `browser_tabs` keeps the pages it read in `details.web`, taken above.
      if (Array.isArray(carried)) continue;
      // A page of the built-in browser (BRW-157): read like a `web_fetch` of its host. An answer all from this machine
      // (BRW-158, decided when it came: `details.local`) taints nothing.
      const details = m.details as { browser?: { domain?: unknown }; local?: unknown } | undefined;
      if (details?.local === true) continue;
      const domain = details?.browser?.domain;
      found.push({ kind: "fetch", domain: typeof domain === "string" && domain ? domain : "browser" });
      continue;
    }
    const details = (m.details ?? {}) as { webSearch?: { query?: unknown }; webFetch?: { domain?: unknown } };
    if (m.toolName === WEB_SEARCH_TOOL) {
      const query = typeof details.webSearch?.query === "string" ? details.webSearch.query : (/^Results for "(.*)" \(\d+\):/.exec(text)?.[1] ?? "");
      found.push({ kind: "search", query });
    } else {
      const domain = typeof details.webFetch?.domain === "string" ? details.webFetch.domain : frame[1]!;
      found.push({ kind: "fetch", domain });
    }
  }
  return mergeTaint(undefined, found);
}

function isSource(v: unknown): v is MessageSource {
  if (typeof v !== "object" || v === null) return false;
  const x = v as Partial<MessageSource>;
  return (x.kind === "parent" || x.kind === "chip") && typeof x.sessionId === "string" && typeof x.title === "string";
}

export function isTaintSource(v: unknown): v is WebTaintSource {
  if (typeof v !== "object" || v === null) return false;
  const x = v as Record<string, unknown>;
  if (x.via !== undefined && !isSource(x.via)) return false;
  return (x.kind === "fetch" && typeof x.domain === "string") || (x.kind === "search" && typeof x.query === "string");
}

/** A saved taint list, only its well-formed entries, as the daemon writes them. */
export function restoreTaint(v: unknown): WebTaintSource[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return mergeTaint(
    undefined,
    v.filter(isTaintSource).map((x) => {
      const base = x.kind === "fetch" ? { kind: "fetch" as const, domain: x.domain } : { kind: "search" as const, query: x.query };
      return x.via ? { ...base, via: { kind: x.via.kind, sessionId: x.via.sessionId, title: x.via.title } } : base;
    }),
  );
}

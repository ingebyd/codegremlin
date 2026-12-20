// Messages sent from the composer that the daemon has not shown back yet (POLISH-225). The daemon puts a prompt to
// an idle session (and the first prompt of a new one) into the transcript only once its turn starts, after the turn
// prepared (a cold model loads, MCP servers start): until then the message is drawn here, at once. It goes when the
// daemon's own copy of it comes (in the transcript or among the waiting messages: matched by text, pictures and time,
// each copy once, never one that was there before the send), when the daemon refuses the prompt (its text goes back
// to the draft, `send.ts`), when the link drops (the snapshot after the reconnect says what the daemon has) and when
// the session is deleted, and when a client takes the message back from the waiting list (REL-242: the daemon tells every
// client, also one that has another session open). Otherwise the daemon puts an accepted prompt in the transcript (a failed start keeps it
// there too, and so does a stop, from this client or another, of the turn it waited for: REL-228), so an open
// transcript waits for that copy; with the transcript of another session open, the
// message goes once a turn of its session that began after the send ended (its snapshot has the copy then). Queued
// messages (`queue.ts`) are not drawn here: they wait in the queue bar.
import { create } from "zustand";
import { supportsKeptStopPrompts, type ChatMessage, type DaemonClient, type PromptImage, type SessionStatus, type TranscriptState } from "@code-gremlin/client";

/** Statuses in which a turn is under way: a message sent then is a follow-up the daemon shows as waiting. */
const BUSY: readonly SessionStatus[] = ["queued", "running", "waiting"];
/** How much earlier than the send the daemon's copy may be stamped, ms: one clock, but it may be set back a little. */
export const CLOCK_SLACK_MS = 2_000;
/** The daemon's copies already matched, kept per session so another sent message never takes one again. */
const MAX_CLAIMS = 20;

type UserMessage = Extract<ChatMessage, { role: "user" }>;

export interface SentMessage {
  id: number;
  text: string;
  /** Its pictures with their data (shown at once); absent: none. */
  images?: readonly PromptImage[];
  /** When it was sent (`Date.now()`, before the command left). */
  sentAt: number;
  /** Sent while a turn was under way: the daemon shows it among the waiting messages. */
  followUp: boolean;
  /** The copies (their keys) the open transcript already had at the send: never this message's own. */
  before?: readonly string[];
}

interface SentState {
  sent: Readonly<Record<string, readonly SentMessage[]>>;
  /** The daemon's copies matched so far, by their keys, per session. */
  claims: Readonly<Record<string, readonly string[]>>;
}

export const useSentStore = create<SentState>(() => ({ sent: {}, claims: {} }));

const EMPTY: readonly SentMessage[] = [];
const NO_CLAIMS: readonly string[] = [];
/** Own keys only: a session id may be an Object.prototype name. */
const own = <T>(rec: Readonly<Record<string, readonly T[]>>, id: string, empty: readonly T[]): readonly T[] => (Object.hasOwn(rec, id) ? rec[id]! : empty);

/** A short hash of `text` (FNV-1a): a claim keeps no words of the message. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/**
 * What tells copies of the daemon's apart: their time, pictures and text. The pictures by the daemon's names (unique in
 * the session, the same in the waiting list and the transcript; codex round 2): two prompts of one millisecond with
 * other pictures keep their keys when the first one reaches the transcript after the second one waited.
 */
const baseKey = (m: UserMessage) => {
  const names = (m.images ?? []).map((x) => x.name).join("/");
  return `${m.timestamp}:${m.images?.length ?? 0}:${hash(names)}:${m.text.length}:${hash(m.text)}`;
};

/** A copy of the daemon's with its key (`baseKey` and which one of the equal copies it is). */
interface Copy {
  key: string;
  message: UserMessage;
}

/**
 * The user's own messages of the transcript and the waiting list stamped at `from` or later, oldest first. Two equal
 * prompts stamped in the same millisecond (REL-228) are two copies: the key counts the equal ones before it, in the
 * transcript and then the waiting list (the client takes a waiting message out when the agent takes it, so one copy is
 * never in both).
 */
function copiesSince(transcript: TranscriptState, from: number): Copy[] {
  const out = new Map<string, Copy>();
  const seen = new Map<string, number>();
  for (const list of [transcript.messages, transcript.waiting ?? []]) {
    for (const m of list) {
      // Only the user's own words: a chip's report or a «continue» is never one of them.
      if (m.role !== "user" || m.timestamp < from || m.origin !== undefined || m.source !== undefined) continue;
      const base = baseKey(m);
      const nth = seen.get(base) ?? 0;
      seen.set(base, nth + 1);
      const key = `${base}#${nth}`;
      out.set(key, { key, message: m });
    }
  }
  return [...out.values()].sort((a, b) => a.message.timestamp - b.message.timestamp);
}

/** Whether `copy` may be the daemon's copy of `s`: its text, as many pictures, the same ones where both have data. */
function sameMessage(s: SentMessage, copy: UserMessage): boolean {
  if (copy.text !== s.text) return false;
  const mine = s.images ?? [];
  const theirs = copy.images ?? [];
  if (mine.length !== theirs.length) return false;
  // The daemon may give a picture another name (one taken in the session): its data tells, when the copy has it.
  return mine.every((x, i) => theirs[i]!.data === undefined || theirs[i]!.data === x.data);
}

let nextId = 1;

/**
 * For each sent message of the session, the daemon's copy that stands for it, if one came: a user message of the
 * transcript or the waiting list like it (`sameMessage`), stamped no earlier than the send, not one another sent
 * message (or a copy matched before) took, nor one the transcript had at the send: two equal messages take two copies.
 */
export function matchSent(sent: readonly SentMessage[], transcript: TranscriptState | null, claims: readonly string[] = NO_CLAIMS): Map<number, string> {
  const out = new Map<number, string>();
  if (sent.length === 0 || !transcript) return out;
  const copies = copiesSince(transcript, Math.min(...sent.map((m) => m.sentAt)) - CLOCK_SLACK_MS);
  if (copies.length === 0) return out;
  const taken = new Set(claims);
  // The newest message first, with the newest copy that may be its own (codex round 2): a later send's copy may come
  // first (a follow-up shows as waiting while the first prompt still waits for its turn), an earlier one's copy is
  // never newer than a later one's. Two equal messages sent a moment apart may swap copies: two rows stay two.
  for (const s of [...sent].reverse()) {
    const before = new Set(s.before);
    const copy = copies.findLast((c) => !taken.has(c.key) && !before.has(c.key) && c.message.timestamp >= s.sentAt - CLOCK_SLACK_MS && sameMessage(s, c.message));
    if (!copy) continue;
    taken.add(copy.key);
    out.set(s.id, copy.key);
  }
  return out;
}

/** The sent messages of the session still to draw: those the open transcript holds no copy of yet. */
export function shownSent(sent: readonly SentMessage[], transcript: TranscriptState | null, claims: readonly string[]): readonly SentMessage[] {
  if (sent.length === 0) return sent;
  const matched = matchSent(sent, transcript, claims);
  return matched.size === 0 ? sent : sent.filter((m) => !matched.has(m.id));
}

export function useSent(sessionId: string): { sent: readonly SentMessage[]; claims: readonly string[] } {
  const sent = useSentStore((x) => own(x.sent, sessionId, EMPTY));
  const claims = useSentStore((x) => own(x.claims, sessionId, NO_CLAIMS));
  return { sent, claims };
}

/** Takes sent message `id` out; `claim`: the copy that stands for it; `forget`: the session is gone, its claims too. */
function removeSent(sessionId: string, id: number, claim?: string, forget = false): void {
  useSentStore.setState((x) => {
    const list = own(x.sent, sessionId, EMPTY);
    const rest = list.filter((m) => m.id !== id);
    const { [sessionId]: _gone, ...others } = x.sent;
    const sent = rest.length > 0 ? { ...others, [sessionId]: rest } : others;
    if (forget) {
      const { [sessionId]: _claims, ...claims } = x.claims;
      return { sent, claims };
    }
    // No message of the session waits any more (codex round 2): its claims go too. A later send leaves out the copies
    // the transcript has then (`copiesBefore`).
    if (rest.length === 0) {
      if (!Object.hasOwn(x.claims, sessionId)) return rest.length === list.length ? x : { sent };
      const { [sessionId]: _claims, ...claims } = x.claims;
      return { sent, claims };
    }
    if (claim === undefined) return rest.length === list.length ? x : { sent };
    return { sent, claims: { ...x.claims, [sessionId]: [...own(x.claims, sessionId, NO_CLAIMS), claim].slice(-MAX_CLAIMS) } };
  });
}

/**
 * The copies the open transcript of the session has now that a message sent now could be taken for (stamped within
 * the clock's slack): `trackSent` leaves them out. Call it before the command leaves.
 */
export function copiesBefore(client: DaemonClient, sessionId: string): string[] {
  const t = client.getState().transcript;
  return t?.sessionId === sessionId ? copiesSince(t, Date.now() - CLOCK_SLACK_MS).map((c) => c.key) : [];
}

/** Whether the pictures of `s` have the sizes `copy` names: a removed message comes without their data (codex round 2). */
function sameSizes(s: SentMessage, copy: UserMessage): boolean {
  return (s.images ?? []).every((x, i) => {
    const bytes = copy.images?.[i]?.bytes;
    return bytes === undefined || bytes === Math.floor((x.data.replace(/=+$/, "").length * 3) / 4);
  });
}

/** The last removal of a waiting message (`waitingRemoval.seq`) the sent messages of a client were checked against. */
const removalsSeen = new WeakMap<DaemonClient, number>();

/**
 * A waiting message was taken back (REL-242), by this client or another: the sent message it was goes too, the newest
 * one like it whose transcript did not have this copy at the send. Once per removal, however many sent messages listen: two equal ones are two rows, one removal takes one.
 */
function dropTakenBack(client: DaemonClient): void {
  const removal = client.getState().waitingRemoval;
  if (!removal || removal.seq <= (removalsSeen.get(client) ?? 0)) return;
  removalsSeen.set(client, removal.seq);
  const { sessionId, message } = removal;
  const key = `${baseKey(message)}#`;
  // REL-253 (5): the copy taken back may be one a sent message already matched. That message is gone from here, and
  // another one like it waits for its own copy: it stays. One claim of the removed copy goes, so the copies left keep
  // their keys free (their count of equal ones before them drops by one).
  const claims = own(useSentStore.getState().claims, sessionId, NO_CLAIMS);
  const claimed = claims.filter((k) => k.startsWith(key));
  if (claimed.length > 0) {
    const t = client.getState().transcript;
    const kept = [...(t?.sessionId === sessionId ? t.messages : []), ...removal.waiting];
    const left = kept.filter((m) => m.role === "user" && m.origin === undefined && m.source === undefined && `${baseKey(m)}#` === key).length;
    if (claimed.length > left) {
      const drop = claimed.at(-1)!;
      useSentStore.setState((x) => ({ claims: { ...x.claims, [sessionId]: own(x.claims, sessionId, NO_CLAIMS).filter((k) => k !== drop) } }));
      return;
    }
  }
  const like = own(useSentStore.getState().sent, sessionId, EMPTY).filter((s) => !s.before?.some((k) => k.startsWith(key)) && message.timestamp >= s.sentAt - CLOCK_SLACK_MS && sameMessage(s, message) && sameSizes(s, message));
  // One clock: the daemon stamped it after its own send and, as a rule, before the next one (codex round 2).
  const mine = like.findLast((s) => s.sentAt <= message.timestamp) ?? like.at(-1);
  if (mine) removeSent(sessionId, mine.id);
}

export interface TrackOptions {
  /** The `prompt` request: its error takes the message out. Null for the first prompt of `create`. */
  reqId: string | null;
  /** When it was sent (`Date.now()` before the command left). */
  sentAt: number;
  /** A turn was under way at the send. */
  followUp?: boolean;
  /** `copiesBefore` at the send. */
  before?: readonly string[];
}

/** Draws a message just sent to the session until the daemon's copy of it comes (or it refused it, the link dropped). */
export function trackSent(client: DaemonClient, sessionId: string, text: string, images: readonly PromptImage[], opts: TrackOptions): void {
  // A removal from before this send is not its own.
  removalsSeen.set(client, client.getState().waitingRemoval?.seq ?? 0);
  const id = nextId++;
  const followUp = opts.followUp === true;
  const msg: SentMessage = { id, text, ...(images.length > 0 ? { images } : {}), sentAt: opts.sentAt, followUp, ...(opts.before?.length ? { before: opts.before } : {}) };
  useSentStore.setState((x) => ({ sent: { ...x.sent, [sessionId]: [...own(x.sent, sessionId, EMPTY), msg] } }));
  let done = false;
  // With another transcript open: the session was seen idle since the send (or was then), and a turn under way after
  // that (codex round 2: the stop of the turn before, still settling at the send, is not this message's turn).
  let idleSeen = !followUp;
  let sawBusy = false;
  const stop = (claim?: string, forget = false) => {
    if (done) return;
    done = true;
    off();
    removeSent(sessionId, id, claim, forget);
  };
  const check = () => {
    if (done) return;
    const st = client.getState();
    if (st.connection.status !== "connected") return stop();
    if (opts.reqId !== null && st.errors.some((e) => e.reqId === opts.reqId)) return stop();
    dropTakenBack(client);
    const list = own(useSentStore.getState().sent, sessionId, EMPTY);
    if (!list.some((m) => m.id === id)) return stop();
    const session = st.sessions.find((x) => x.id === sessionId);
    if (!session) return stop(undefined, true);
    const t = st.transcript?.sessionId === sessionId ? st.transcript : null;
    const claim = matchSent(list, t, own(useSentStore.getState().claims, sessionId, NO_CLAIMS)).get(id);
    if (claim !== undefined) return stop(claim);
    // The status is followed with any transcript open (REL-228: a switch to another session while the model loads
    // keeps what the turn did so far). The open transcript of the session gets the copy, so a turn's end takes the
    // message out only while another one is open: a stop before the send was settled ends the old turn, and the
    // message waits for the next one.
    const open = t?.status === "ready";
    if (BUSY.includes(session.status)) sawBusy ||= idleSeen;
    else if (sawBusy) {
      if (!open) return stop();
    } else idleSeen = true;
  };
  const off = client.subscribe(check);
  check();
}

/**
 * Stops the session's turn (`client.abort`). The daemon keeps the prompts that waited for the next turn in the
 * transcript (REL-228), so their copies come to an open transcript; with another one open the session's sent messages
 * go now (codex round 2): every one of them is in the transcript after this stop (the prompt went before it on the
 * same link), so its snapshot has them. An older daemon drops them with no word of it, so they go here too.
 */
export function stopSession(client: DaemonClient, sessionId: string): void {
  const st = client.getState();
  const open = st.transcript?.sessionId === sessionId && st.transcript.status === "ready";
  if ((!open || !supportsKeptStopPrompts(st.protocol)) && Object.hasOwn(useSentStore.getState().sent, sessionId)) {
    useSentStore.setState((x) => {
      const { [sessionId]: _gone, ...sent } = x.sent;
      const { [sessionId]: _claims, ...claims } = x.claims;
      return { sent, claims };
    });
  }
  client.abort(sessionId);
}

/** Whether a turn of the session is under way now (a message sent now is a follow-up). */
export function sessionBusy(client: DaemonClient, sessionId: string): boolean {
  const s = client.getState().sessions.find((x) => x.id === sessionId);
  return !!s && BUSY.includes(s.status);
}

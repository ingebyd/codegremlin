// The search index of past chats (MEM-129, SPEC «Память»): `<GREMLIN_HOME>/memory.sqlite`. Pieces of the user's and
// the model's messages of chat sessions (never code sessions), each with its chat's id, title and the message's time.
// Words: two FTS5 tables, `unicode61` (word prefixes of a light stem: «кошку» finds «кошка») and `trigram` (parts of
// words: «поминан» finds «запоминание»). Meaning: vectors from the embedding model the settings name (`/v1/embeddings`
// of a connected server), kept as BLOBs in the same file and compared here (the history is small). The lists merge by
// RRF. Without an embedding model, or while its server is down, the search is by words alone, without an error.
// Vectors are made in the background, a batch at a time, and retried later when the server does not answer.
// The index is derived data: a file it cannot open is made again from the sessions.
import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { gremlinHome } from "../store.ts";
import type { Embedder } from "./embeddings.ts";

/** Default file: `<GREMLIN_HOME>/memory.sqlite`. */
export function defaultChatIndexPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(gremlinHome(env), "memory.sqlite");
}

/** Schema version (`PRAGMA user_version`): another one makes the index again. */
const SCHEMA = 1;
/** Longest piece of a message, characters. */
export const CHUNK_CHARS = 800;
/** Pieces each list of a search takes before the merge. */
const LIST_DEPTH = 50;
/** RRF constant. */
const RRF_K = 60;
/** Pieces a search returns by default and at most. */
export const SEARCH_HITS = 6;
export const MAX_SEARCH_HITS = 10;
/** Longest text of one hit, characters. */
export const HIT_CHARS = CHUNK_CHARS;
/** Texts per embedding request. */
const EMBED_BATCH = 16;
/** First retry after a failed embedding request, ms; doubles up to `MAX_RETRY_MS`. */
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 10 * 60_000;
/**
 * Least cosine similarity of a piece to the query's vector: below it the piece is not near enough to count (else the
 * meaning list would always bring something, related or not).
 */
export const MIN_SIMILARITY = 0.3;
/** How long a search waits for the query's vector, ms: past it the search is by words. */
const QUERY_EMBED_MS = 4000;

/** A chat as the index takes it: its id, title, last activity and transcript. */
export interface IndexedChat {
  id: string;
  title: string;
  updatedAt: number;
  messages: readonly AgentMessage[];
}

/** One found piece. `message`: the message's number in its chat (1-based), for `chat_read`'s `around`. */
export interface IndexHit {
  chatId: string;
  title: string;
  /** The message's time, ms since epoch. */
  at: number;
  message: number;
  role: "user" | "assistant";
  text: string;
}

export interface SearchOptions {
  /** Pieces at or after this time, ms. */
  from?: number;
  /** Pieces at or before this time, ms. */
  to?: number;
  /** Chats left out (the current one). */
  exclude?: readonly string[];
  /** Pieces to return (1..MAX_SEARCH_HITS). Default `SEARCH_HITS`. */
  limit?: number;
}

export interface IndexStats {
  chats: number;
  chunks: number;
  /** Pieces with a vector of the current embedding model. */
  vectors: number;
}

/** The text of a user or assistant message the index keeps; "" for anything else (tool results, daemon notes). */
export function messageText(m: AgentMessage): { role: "user" | "assistant"; text: string } | undefined {
  const x = m as { role?: string; content?: unknown; origin?: unknown };
  if (x.role === "user") {
    // A note the daemon put in (a chip's report, a question's origin) is not the user's words.
    if (x.origin) return undefined;
    const text = textParts(x.content);
    return text ? { role: "user", text } : undefined;
  }
  if (x.role === "assistant") {
    // Reasoning some servers leave in the text (`<think>` blocks) is not the answer.
    const text = textParts(x.content).replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
    return text ? { role: "assistant", text } : undefined;
  }
  return undefined;
}

function textParts(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string" ? [(c as { text: string }).text] : []))
    .join("")
    .trim();
}

/** Pieces of a message's text: at most `CHUNK_CHARS` each, cut at a paragraph, a sentence or a space where it can. */
export function chunkText(text: string, max = CHUNK_CHARS): string[] {
  const out: string[] = [];
  let rest = text.replace(/\r\n?/g, "\n").trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const cut = [head.lastIndexOf("\n\n"), lastSentenceEnd(head), head.lastIndexOf("\n"), head.lastIndexOf(" ")].find((i) => i > max / 2) ?? max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function lastSentenceEnd(s: string): number {
  let at = -1;
  for (const m of s.matchAll(/[.!?…]\s/g)) at = m.index! + 1;
  return at;
}

/** Russian endings a light stem drops, longest first. */
const RU_ENDINGS = [
  "иями", "ями", "ами", "ого", "его", "ому", "ему", "ыми", "ими", "ией",
  "ой", "ей", "ий", "ый", "ая", "яя", "ое", "ее", "ые", "ие", "ую", "юю", "ом", "ем", "ам", "ям", "ах", "ях", "ов", "ев", "ью", "ия", "ию",
  "а", "я", "о", "е", "ы", "и", "у", "ю", "ь", "й",
];

/**
 * A light stem of a query word: a Russian ending dropped (the stem keeps at least 3 letters), an English plural or
 * `-ing`/`-ed`. The index is searched by the stem's prefix (words) and as a part of words (trigrams).
 */
export function stemOf(word: string): string {
  const w = word.toLowerCase();
  if (/[а-яё]/.test(w)) {
    for (const e of RU_ENDINGS) if (w.endsWith(e) && w.length - e.length >= 3) return w.slice(0, -e.length);
    return w;
  }
  const en = w.replace(/(ing|ed|es|s)$/, "");
  return en.length >= 3 ? en : w;
}

/** The words of a query (letters and digits), lowercased, each once, at most 12. */
export function queryWords(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 12);
}

const toBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -Infinity;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : -Infinity;
}

const hashOf = (text: string) => Bun.hash(text).toString(36);

/** What a chat's pieces were made from: an unchanged chat is not indexed again. */
const fingerprintOf = (chat: IndexedChat) => `${chat.messages.length}:${(chat.messages.at(-1) as { timestamp?: number } | undefined)?.timestamp ?? 0}`;

interface ChunkRow {
  rowid: number;
  hash: string;
}

export interface ChatIndexOptions {
  /** The embedding model now, or none. Asked again before each pass (the settings may have changed). */
  embedder?: () => Embedder | undefined;
  /** First retry after a failed embedding request, ms (tests shorten it). */
  retryMs?: number;
}

export class ChatIndex {
  private db: Database;
  private embedderOf: () => Embedder | undefined;
  private readonly retryMs: number;
  private retryDelay: number;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** The background pass that makes vectors, while it runs. */
  private pass: Promise<void> | undefined;
  /** Another pass was asked for while one ran. */
  private again = false;
  private abort: AbortController | undefined;
  private closed = false;

  constructor(
    readonly path: string = defaultChatIndexPath(),
    opts: ChatIndexOptions = {},
  ) {
    this.embedderOf = opts.embedder ?? (() => undefined);
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.retryDelay = this.retryMs;
    this.db = this.open();
  }

  /** Opens the file; one it cannot use (broken, another schema) is moved aside and made again. */
  private open(): Database {
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      return this.openAt();
    } catch (err) {
      console.warn(`[chat-index] cannot use ${this.path}, making it again:`, err instanceof Error ? err.message : err);
      if (this.path !== ":memory:") {
        for (const ext of ["", "-wal", "-shm"]) {
          try {
            renameSync(`${this.path}${ext}`, `${this.path}${ext}.broken`);
          } catch {
            // Not there.
          }
        }
      }
      return this.openAt();
    }
  }

  private openAt(): Database {
    // A link (or anything but a plain file) in the index's place is never opened: it could be another database.
    if (this.path !== ":memory:") {
      const st = lstatSync(this.path, { throwIfNoEntry: false });
      if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`${this.path} is not a plain file`);
    }
    const db = new Database(this.path, { create: true });
    try {
      if (this.path !== ":memory:") chmodSync(this.path, 0o600);
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA foreign_keys = ON");
      const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version !== SCHEMA) {
        for (const t of ["vectors", "words", "trigrams", "chunks", "chats"]) db.run(`DROP TABLE IF EXISTS ${t}`);
        db.run("CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL, fingerprint TEXT NOT NULL)");
        // AUTOINCREMENT: a deleted piece's rowid is never given to another, so a late vector cannot land on it.
        db.run(
          "CREATE TABLE chunks (rowid INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, message INTEGER NOT NULL, part INTEGER NOT NULL, role TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL)",
        );
        db.run("CREATE INDEX chunks_chat ON chunks(chat_id, message, part)");
        db.run("CREATE TABLE vectors (chunk_id INTEGER PRIMARY KEY REFERENCES chunks(rowid) ON DELETE CASCADE, model TEXT NOT NULL, vec BLOB NOT NULL)");
        db.run("CREATE INDEX vectors_model ON vectors(model)");
        db.run("CREATE VIRTUAL TABLE words USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')");
        db.run("CREATE VIRTUAL TABLE trigrams USING fts5(text, tokenize = 'trigram')");
        db.run(`PRAGMA user_version = ${SCHEMA}`);
      }
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** The embedding model is asked through this from now on (the server wires its own settings). */
  setEmbedder(embedder: () => Embedder | undefined): void {
    this.embedderOf = embedder;
    this.wake();
  }

  /** The settings changed (another model): a waiting retry goes now, from the first delay. */
  wake(): void {
    if (this.closed) return;
    // A request to the old model still under way goes: the pass starts again with the new one.
    this.abort?.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = this.retryMs;
    this.kick();
  }

  /** Indexes a chat again: changed and new pieces in, gone ones out (their vectors with them). */
  update(chat: IndexedChat): void {
    if (this.closed) return;
    const fingerprint = fingerprintOf(chat);
    const known = this.db.query("SELECT title, fingerprint FROM chats WHERE id = ?").get(chat.id) as { title: string; fingerprint: string } | null;
    if (known && known.fingerprint === fingerprint) {
      if (known.title !== chat.title) this.setTitle(chat.id, chat.title);
      return;
    }
    const old = new Map<string, ChunkRow>();
    for (const r of this.db.query("SELECT rowid, message, part, hash FROM chunks WHERE chat_id = ?").all(chat.id) as (ChunkRow & { message: number; part: number })[]) {
      old.set(`${r.message}:${r.part}`, { rowid: r.rowid, hash: r.hash });
    }
    const insert = this.db.query("INSERT INTO chunks (chat_id, message, part, role, at, text, hash) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING rowid");
    const words = this.db.query("INSERT INTO words (rowid, text) VALUES (?, ?)");
    const trigrams = this.db.query("INSERT INTO trigrams (rowid, text) VALUES (?, ?)");
    this.db.transaction(() => {
      this.db.query("INSERT INTO chats (id, title, updated_at, fingerprint) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at, fingerprint = excluded.fingerprint").run(
        chat.id,
        chat.title,
        chat.updatedAt,
        fingerprint,
      );
      for (const [i, m] of chat.messages.entries()) {
        const found = messageText(m);
        if (!found) continue;
        const at = (m as { timestamp?: number }).timestamp ?? chat.updatedAt;
        for (const [part, text] of chunkText(found.text).entries()) {
          const key = `${i + 1}:${part}`;
          const hash = hashOf(`${found.role}\n${text}`);
          const was = old.get(key);
          if (was && was.hash === hash) {
            old.delete(key);
            continue;
          }
          if (was) {
            this.dropChunks([was.rowid]);
            old.delete(key);
          }
          const { rowid } = insert.get(chat.id, i + 1, part, found.role, at, text, hash) as { rowid: number };
          words.run(rowid, text);
          trigrams.run(rowid, text);
        }
      }
      this.dropChunks([...old.values()].map((r) => r.rowid));
    })();
    this.kick();
  }

  /** A renamed chat's title. */
  setTitle(id: string, title: string): void {
    if (this.closed) return;
    this.db.query("UPDATE chats SET title = ? WHERE id = ?").run(title, id);
  }

  /** Removes a chat: its pieces, words and vectors, at once. */
  remove(id: string): void {
    if (this.closed) return;
    this.db.transaction(() => {
      const rows = this.db.query("SELECT rowid FROM chunks WHERE chat_id = ?").all(id) as { rowid: number }[];
      this.dropChunks(rows.map((r) => r.rowid));
      this.db.query("DELETE FROM chats WHERE id = ?").run(id);
    })();
  }

  private dropChunks(rowids: number[]): void {
    const w = this.db.query("DELETE FROM words WHERE rowid = ?");
    const t = this.db.query("DELETE FROM trigrams WHERE rowid = ?");
    const v = this.db.query("DELETE FROM vectors WHERE chunk_id = ?");
    const c = this.db.query("DELETE FROM chunks WHERE rowid = ?");
    for (const id of rowids) {
      w.run(id);
      t.run(id);
      v.run(id);
      c.run(id);
    }
  }

  /**
   * Brings the index in line with the chats there are (daemon start): chats not among them go, changed and new ones
   * are indexed. Returns how many were removed and indexed.
   */
  sync(chats: readonly IndexedChat[]): { removed: number; indexed: number } {
    if (this.closed) return { removed: 0, indexed: 0 };
    const live = new Map(chats.map((c) => [c.id, c]));
    const known = this.db.query("SELECT id, fingerprint FROM chats").all() as { id: string; fingerprint: string }[];
    let removed = 0;
    for (const k of known) {
      if (live.has(k.id)) continue;
      this.remove(k.id);
      removed++;
    }
    const fingerprints = new Map(known.map((k) => [k.id, k.fingerprint]));
    let indexed = 0;
    for (const c of chats) {
      if (fingerprints.get(c.id) === fingerprintOf(c)) continue;
      this.update(c);
      indexed++;
    }
    this.kick();
    return { removed, indexed };
  }

  /** Drops every vector and every piece (`memory.reindex`); the caller indexes the chats again. */
  clear(): void {
    if (this.closed) return;
    this.abort?.abort();
    this.db.transaction(() => {
      for (const t of ["vectors", "words", "trigrams", "chunks", "chats"]) this.db.run(`DELETE FROM ${t}`);
    })();
  }

  stats(): IndexStats {
    if (this.closed) return { chats: 0, chunks: 0, vectors: 0 };
    const count = (sql: string, ...args: string[]) => (this.db.query(sql).get(...args) as { n: number }).n;
    const model = this.embedderOf()?.key;
    return {
      chats: count("SELECT count(*) AS n FROM chats"),
      chunks: count("SELECT count(*) AS n FROM chunks"),
      vectors: model ? count("SELECT count(*) AS n FROM vectors WHERE model = ?", model) : 0,
    };
  }

  /** Searches the pieces: words (two FTS lists) and, with an embedding model, meaning; merged by RRF. */
  async search(query: string, opts: SearchOptions = {}): Promise<IndexHit[]> {
    if (this.closed) return [];
    const limit = Math.min(MAX_SEARCH_HITS, Math.max(1, Math.floor(opts.limit ?? SEARCH_HITS)));
    const where = this.filter(opts);
    const lists: number[][] = [];
    const stems = queryWords(query).map(stemOf);
    if (stems.length > 0) {
      const prefix = stems.map((s) => `"${s}"*`).join(" OR ");
      lists.push(this.ftsList("words", prefix, where));
      const parts = stems.filter((s) => [...s].length >= 3);
      if (parts.length > 0) lists.push(this.ftsList("trigrams", parts.map((s) => `"${s}"`).join(" OR "), where));
    }
    const vectors = await this.vectorList(query, where);
    if (vectors) lists.push(vectors);
    const scores = new Map<number, number>();
    for (const list of lists) for (const [rank, id] of list.entries()) scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
    const best = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
    if (this.closed) return [];
    const row = this.db.query("SELECT c.chat_id, h.title, c.at, c.message, c.role, c.text FROM chunks c JOIN chats h ON h.id = c.chat_id WHERE c.rowid = ?");
    const hits: IndexHit[] = [];
    for (const [id] of best) {
      const r = row.get(id) as { chat_id: string; title: string; at: number; message: number; role: "user" | "assistant"; text: string } | null;
      if (!r) continue;
      hits.push({ chatId: r.chat_id, title: r.title, at: r.at, message: r.message, role: r.role, text: r.text.length > HIT_CHARS ? `${r.text.slice(0, HIT_CHARS - 1).trimEnd()}…` : r.text });
    }
    return hits;
  }

  /** The SQL of the date range and the chats left out, over `chunks` as `c`. */
  private filter(opts: SearchOptions): { sql: string; args: (string | number)[] } {
    const parts: string[] = [];
    const args: (string | number)[] = [];
    if (opts.from !== undefined) {
      parts.push("c.at >= ?");
      args.push(opts.from);
    }
    if (opts.to !== undefined) {
      parts.push("c.at <= ?");
      args.push(opts.to);
    }
    const exclude = opts.exclude ?? [];
    if (exclude.length > 0) {
      parts.push(`c.chat_id NOT IN (${exclude.map(() => "?").join(", ")})`);
      args.push(...exclude);
    }
    return { sql: parts.length > 0 ? ` AND ${parts.join(" AND ")}` : "", args };
  }

  private ftsList(table: "words" | "trigrams", match: string, where: { sql: string; args: (string | number)[] }): number[] {
    try {
      const rows = this.db
        .query(`SELECT c.rowid AS id FROM ${table} f JOIN chunks c ON c.rowid = f.rowid WHERE ${table} MATCH ?${where.sql} ORDER BY bm25(${table}) LIMIT ${LIST_DEPTH}`)
        .all(match, ...where.args) as { id: number }[];
      return rows.map((r) => r.id);
    } catch (err) {
      console.warn(`[chat-index] ${table} search failed:`, err instanceof Error ? err.message : err);
      return [];
    }
  }

  /** The pieces nearest the query's vector; undefined without a model, without vectors, or when the server fails. */
  private async vectorList(query: string, where: { sql: string; args: (string | number)[] }): Promise<number[] | undefined> {
    const embedder = this.embedderOf();
    if (!embedder || !query.trim()) return undefined;
    const has = this.db.query("SELECT 1 FROM vectors WHERE model = ? LIMIT 1").get(embedder.key);
    if (!has) return undefined;
    let q: Float32Array;
    try {
      const [v] = await embedder.embed([query], AbortSignal.timeout(QUERY_EMBED_MS));
      if (!v) return undefined;
      q = v;
    } catch (err) {
      console.warn("[chat-index] cannot embed the query, searching by words:", err instanceof Error ? err.message : err);
      return undefined;
    }
    if (this.closed) return undefined;
    const rows = this.db
      .query(`SELECT v.chunk_id AS id, v.vec AS vec FROM vectors v JOIN chunks c ON c.rowid = v.chunk_id WHERE v.model = ?${where.sql}`)
      .all(embedder.key, ...where.args) as { id: number; vec: Uint8Array }[];
    return rows
      .map((r) => ({ id: r.id, s: cosine(q, fromBlob(r.vec)) }))
      .filter((r) => Number.isFinite(r.s) && r.s >= MIN_SIMILARITY)
      .sort((a, b) => b.s - a.s)
      .slice(0, LIST_DEPTH)
      .map((r) => r.id);
  }

  /** Starts a background pass that makes missing vectors (a running one goes on once more). */
  kick(): void {
    if (this.closed) return;
    if (this.pass) {
      this.again = true;
      return;
    }
    if (this.retryTimer) return;
    this.pass = this.embedAll()
      .catch((err) => console.warn("[chat-index] embedding pass failed:", err instanceof Error ? err.message : err))
      .finally(() => {
        this.pass = undefined;
        if (this.again && !this.closed && !this.retryTimer) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Resolves when no background pass runs (tests). */
  async idle(): Promise<void> {
    while (this.pass) await this.pass;
  }

  private async embedAll(): Promise<void> {
    for (;;) {
      this.again = false;
      const embedder = this.embedderOf();
      if (!embedder || this.closed) return;
      // Vectors of another model are of no use to this one's queries.
      this.db.query("DELETE FROM vectors WHERE model != ?").run(embedder.key);
      const batch = this.db
        .query("SELECT c.rowid AS id, c.text AS text, c.hash AS hash FROM chunks c LEFT JOIN vectors v ON v.chunk_id = c.rowid WHERE v.chunk_id IS NULL ORDER BY c.rowid DESC LIMIT ?")
        .all(EMBED_BATCH) as { id: number; text: string; hash: string }[];
      if (batch.length === 0) return;
      const abort = new AbortController();
      this.abort = abort;
      let vectors: Float32Array[];
      try {
        vectors = await embedder.embed(
          batch.map((b) => b.text),
          AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]),
        );
        if (vectors.length !== batch.length) throw new Error(`the server returned ${vectors.length} vectors for ${batch.length} texts`);
      } catch (err) {
        if (this.closed || abort.signal.aborted) return;
        console.warn(`[chat-index] embeddings failed, retrying in ${Math.round(this.retryDelay / 1000)} s:`, err instanceof Error ? err.message : err);
        this.scheduleRetry();
        return;
      } finally {
        if (this.abort === abort) this.abort = undefined;
      }
      if (this.closed) return;
      this.retryDelay = this.retryMs;
      // The model may have changed, or the piece gone (its chat deleted) while the request ran: then nothing lands.
      if (this.embedderOf()?.key !== embedder.key) continue;
      const put = this.db.query("INSERT OR REPLACE INTO vectors (chunk_id, model, vec) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM chunks WHERE rowid = ? AND hash = ?)");
      this.db.transaction(() => {
        for (const [i, b] of batch.entries()) put.run(b.id, embedder.key, toBlob(vectors[i]!), b.id, b.hash);
      })();
      // Let a turn's work in between.
      await Bun.sleep(0);
    }
  }

  private scheduleRetry(): void {
    const delay = this.retryDelay;
    this.retryDelay = Math.min(MAX_RETRY_MS, this.retryDelay * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.kick();
    }, delay);
    this.retryTimer.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort?.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    // A pass still awaiting its request checks `closed` before it touches the file again.
    this.db.close();
  }
}

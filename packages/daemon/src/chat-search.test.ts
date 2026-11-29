// Search of past chats (MEM-129): the index (pieces, words in two FTS5 tables, vectors), Russian word forms, the
// hybrid merge, search without an embedding model or with its server down, a deleted chat gone at once, the check
// against the sessions at start, the limits of the tools, the current chat left out; and `memory_write` mode
// `project`, `owner.md` headings in the chat prompt. The LLM is a fake `streamFn`; the embedding server is a fake one
// on a local port; the data folder is a temporary one, never the user's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { ChatIndex, chunkText, HIT_CHARS, stemOf, type IndexedChat } from "./memory/chat-index.ts";
import { chatDigest, demoteHeadings } from "./memory/digest.ts";
import { requestEmbeddings, type Embedder } from "./memory/embeddings.ts";
import { MemorySettingsStore } from "./memory/settings.ts";
import { MemoryStore } from "./memory/store.ts";
import { localModel } from "./models.ts";
import { decide } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import type { SessionStatus } from "./protocol.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { createChatReadTool, createChatsSearchTool, READ_MESSAGE_CHARS, READ_OUTPUT_CHARS, SEARCH_OUTPUT_CHARS } from "./tools/chats.ts";
import { createMemoryTools } from "./tools/memory.ts";

let root: string;
const managers: SessionManager[] = [];
const indexes: ChatIndex[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chat-search-")));
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  for (const i of indexes.splice(0)) i.close();
  for (const s of servers.splice(0)) s.stop(true);
  await rm(root, { recursive: true, force: true });
});

// ---- a fake embedding model: a vector per "concept", so synonyms meet with no word in common ----

const CONCEPTS: string[][] = [
  ["машин", "автомобил", "авто", "car"],
  ["кошк", "кот", "cat"],
  ["отпуск", "путешеств", "поездк", "trip"],
  ["код", "программ", "code"],
];

function fakeVector(text: string): number[] {
  const t = text.toLowerCase();
  const v = CONCEPTS.map((words) => words.filter((w) => t.includes(w)).length);
  v.push(0.05);
  return v;
}

/** A fake `/v1/embeddings` server. `down` answers 503; `gate` holds every request until it resolves. */
function embeddingServer() {
  const state = { down: false, requests: 0, gate: undefined as Promise<void> | undefined };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/embeddings" || req.method !== "POST") return new Response("no", { status: 404 });
      state.requests++;
      if (state.gate) await state.gate;
      if (state.down) return new Response("down", { status: 503 });
      const body = (await req.json()) as { input: string[]; model: string };
      return Response.json({ data: body.input.map((t, index) => ({ index, embedding: fakeVector(t) })) });
    },
  });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}/v1`;
  const embedder: Embedder = { key: "fake\u0000embed", embed: (texts, signal) => requestEmbeddings(url, "embed", texts, undefined, signal) };
  return { state, url, embedder };
}

const user = (text: string, at = Date.now()): AgentMessage => ({ role: "user", content: text, timestamp: at }) as AgentMessage;
const assistant = (text: string, at = Date.now()): AgentMessage =>
  ({ role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "local", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: at }) as AgentMessage;
const toolResult = (text: string): AgentMessage => ({ role: "toolResult", toolCallId: "c1", toolName: "x", content: [{ type: "text", text }], isError: false, timestamp: Date.now() }) as AgentMessage;

function chat(id: string, title: string, messages: AgentMessage[]): IndexedChat {
  return { id, title, updatedAt: Date.now(), messages };
}

function makeIndex(embedder?: Embedder, retryMs?: number) {
  const index = new ChatIndex(join(root, "memory.sqlite"), { ...(embedder ? { embedder: () => embedder } : {}), ...(retryMs ? { retryMs } : {}) });
  indexes.push(index);
  return index;
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settled(m: SessionManager, id: string) {
  for (let i = 0; i < 2000; i++) {
    const s = m.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`session ${id} did not settle`);
}

function setup(opts: { embedder?: Embedder; store?: SessionStore<SessionRecord>; index?: ChatIndex } = {}) {
  const llm = createFakeLlm();
  const chatIndex = opts.index ?? makeIndex(opts.embedder);
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 32768, "http://llm.test/v1"),
    systemPrompt: systemPromptBuilder(),
    memory: new MemoryStore(join(root, "home", "memory")),
    chatIndex,
    permissions: new PermissionRules(),
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
    ...(opts.store ? { store: opts.store } : {}),
  });
  managers.push(manager);
  return { llm, manager, chatIndex };
}

const toolText = (m: AgentMessage | undefined) => ((m as { content?: { text?: string }[] } | undefined)?.content ?? []).map((c) => c.text ?? "").join("");

describe("the index", () => {
  test("pieces of user and assistant text only, with chat id, title and time; long messages cut into pieces", async () => {
    const index = makeIndex();
    const long = Array.from({ length: 40 }, (_, i) => `Предложение номер ${i} про отпуск в горах.`).join(" ");
    index.update(chat("a", "Отпуск", [user("Куда поехать в отпуск?", 1000), assistant(long, 2000), toolResult("секретный вывод инструмента")]));
    expect(index.stats()).toEqual({ chats: 1, chunks: 1 + chunkText(long).length, vectors: 0 });
    expect(chunkText(long).length).toBeGreaterThan(1);
    expect(chunkText(long).every((p) => p.length <= 800)).toBe(true);
    const hit = (await index.search("отпуск")).find((h) => h.message === 1);
    expect(hit).toMatchObject({ chatId: "a", title: "Отпуск", at: 1000, message: 1, role: "user" });
    expect(await index.search("секретный")).toEqual([]);
    // The same chat again changes nothing; a new message adds its piece only; a renamed chat shows its new title.
    index.update(chat("a", "Отпуск", [user("Куда поехать в отпуск?", 1000), assistant(long, 2000), toolResult("x")]));
    const before = index.stats().chunks;
    index.update(chat("a", "Отпуск летом", [user("Куда поехать в отпуск?", 1000), assistant(long, 2000), toolResult("x"), user("А зимой?", 3000)]));
    expect(index.stats().chunks).toBe(before + 1);
    expect((await index.search("зимой"))[0]).toMatchObject({ title: "Отпуск летом", message: 4 });
  });

  test("the file is the owner's alone; a broken file is made again", async () => {
    const path = join(root, "memory.sqlite");
    makeIndex().close();
    expect((await Bun.file(path).stat()).mode & 0o777).toBe(0o600);
    await Bun.write(path, "not a database at all, just text that is long enough to be read as a header".repeat(20));
    const index = makeIndex();
    index.update(chat("a", "A", [user("привет")]));
    expect((await index.search("привет")).length).toBe(1);
  });

  test("Russian word forms: case endings, parts of words", async () => {
    const index = makeIndex();
    index.update(chat("a", "Кошки", [user("Моя кошка любит рыбу")]));
    index.update(chat("b", "Память", [assistant("Запоминание слов идёт лучше по утрам")]));
    index.update(chat("c", "Индекс", [assistant("Переиндексация базы заняла час")]));
    for (const q of ["кошку", "кошки", "кошкой", "Кошка"]) expect((await index.search(q)).map((h) => h.chatId)).toEqual(["a"]);
    expect((await index.search("запоминания")).map((h) => h.chatId)).toEqual(["b"]);
    expect((await index.search("поминан")).map((h) => h.chatId)).toEqual(["b"]);
    // A part inside a word: only the trigram table finds it.
    expect((await index.search("индексация")).map((h) => h.chatId)).toEqual(["c"]);
    expect(stemOf("кошкой")).toBe("кошк");
    expect(stemOf("кот")).toBe("кот");
    // Nothing to search for: no error.
    expect(await index.search("!!! ??")).toEqual([]);
  });
});

describe("embeddings", () => {
  test("hybrid: meaning finds a synonym, both lists together rank first", async () => {
    const { embedder, state } = embeddingServer();
    const index = makeIndex(embedder);
    index.update(chat("a", "Машины", [user("Какую машину купить для города?")]));
    index.update(chat("b", "Авто", [user("Автомобиль или машина: в чём разница?")]));
    index.update(chat("c", "Кошки", [user("Чем кормить кошку?")]));
    await index.idle();
    expect(index.stats().vectors).toBe(3);
    expect(state.requests).toBeGreaterThan(0);
    // «автомобиль»: words find only b; meaning finds a too, and b (both lists) ranks first.
    const hits = await index.search("автомобиль");
    expect(hits[0]!.chatId).toBe("b");
    expect(hits.map((h) => h.chatId)).toContain("a");
    // Vectors are BLOBs of float32 in the same file.
    const db = new Database(join(root, "memory.sqlite"), { readonly: true });
    const row = db.query("SELECT typeof(vec) AS t, length(vec) AS n FROM vectors LIMIT 1").get() as { t: string; n: number };
    db.close();
    expect(row).toEqual({ t: "blob", n: 5 * 4 });
  });

  test("without an embedding model: words only, no error", async () => {
    const index = makeIndex();
    index.update(chat("a", "Машины", [user("Какую машину купить для города?")]));
    await index.idle();
    expect(index.stats().vectors).toBe(0);
    expect(await index.search("автомобиль")).toEqual([]);
    expect((await index.search("машины")).map((h) => h.chatId)).toEqual(["a"]);
  });

  test("the server down: words only, no error; the vectors are made later", async () => {
    const { embedder, state } = embeddingServer();
    state.down = true;
    const index = makeIndex(embedder, 30);
    index.update(chat("a", "Машины", [user("Какую машину купить?")]));
    await index.idle();
    expect(index.stats().vectors).toBe(0);
    expect((await index.search("машину")).map((h) => h.chatId)).toEqual(["a"]);
    state.down = false;
    for (let i = 0; i < 200 && index.stats().vectors === 0; i++) await Bun.sleep(10);
    expect(index.stats().vectors).toBe(1);
    expect((await index.search("автомобиль")).map((h) => h.chatId)).toEqual(["a"]);
  });

  test("a turn is not held by the embeddings; a chat deleted while its vectors are made gets none", async () => {
    const { embedder, state } = embeddingServer();
    let release!: () => void;
    state.gate = new Promise<void>((r) => (release = r));
    const { manager, chatIndex, llm } = setup({ embedder });
    llm.reply({ text: ["Про машины."] });
    const a = await manager.create({ cwd: "", chat: true, prompt: "расскажи про машины", model: "m", title: "Машины" });
    // Done while the embedding request hangs.
    expect((await settled(manager, a.id)).status).toBe("done");
    for (let i = 0; i < 200 && state.requests === 0; i++) await Bun.sleep(5);
    expect(state.requests).toBe(1);
    expect(new Set((await chatIndex.search("машины")).map((h) => h.chatId))).toEqual(new Set([a.id]));
    await manager.delete(a.id);
    release();
    await chatIndex.idle();
    expect(chatIndex.stats()).toEqual({ chats: 0, chunks: 0, vectors: 0 });
  });

  test("the settings: none by default, a connection that can embed, written to config.json", async () => {
    const path = join(root, "config.json");
    const known = (id: string) => id === "local";
    const { store } = await MemorySettingsStore.load(path, known);
    expect(store.settings()).toEqual({ embeddings: null });
    await expect(store.set({ embeddings: { connectionId: "cloud", modelId: "e" } })).rejects.toMatchObject({ code: "memory_settings_invalid", params: { field: "connectionId" } });
    await expect(store.set({ embeddings: { connectionId: "local" } as never })).rejects.toMatchObject({ code: "memory_settings_invalid", params: { field: "embeddings" } });
    await store.set({ embeddings: { connectionId: "local", modelId: "qwen3-embedding" } });
    const again = await MemorySettingsStore.load(path, known);
    expect(again.store.settings()).toEqual({ embeddings: { connectionId: "local", modelId: "qwen3-embedding" } });
    await again.store.set({ embeddings: null });
    expect((await MemorySettingsStore.load(path, known)).store.settings()).toEqual({ embeddings: null });
  });
});

describe("chats in sessions", () => {
  test("a chat is indexed after its turn; the tools are in chats only and always allowed; the prompt says when to search", async () => {
    const { manager, llm, chatIndex } = setup();
    llm.reply({ text: ["Про кошек."] });
    const a = await manager.create({ cwd: "", chat: true, prompt: "Расскажи про кошку", model: "m", title: "Кошки" });
    await settled(manager, a.id);
    expect((await chatIndex.search("кошка")).map((h) => [h.chatId, h.role])).toEqual([[a.id, "user"]]);
    const names = (llm.calls[0]!.tools ?? []).map((t) => t.name);
    expect(names).toContain("chats_search");
    expect(names).toContain("chat_read");
    expect(llm.calls[0]!.systemPrompt).toContain("# Past chats");
    const code = await manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m" });
    await settled(manager, code.id);
    expect((llm.calls.at(-1)!.tools ?? []).map((t) => t.name)).not.toContain("chats_search");
    expect(llm.calls.at(-1)!.systemPrompt).not.toContain("Past chats");
    // A code session is never indexed.
    expect(chatIndex.stats().chats).toBe(1);
    for (const tool of ["chats_search", "chat_read"]) {
      expect(await decide({ tool, args: {}, cwd: "/", mode: "ask", sessionId: "x" } as never, new PermissionRules())).toEqual({ allow: true });
    }
  });

  test("the current chat is left out; a deleted chat leaves the search at once", async () => {
    const { manager, llm, chatIndex } = setup();
    llm.reply({ text: ["Ок."] });
    const a = await manager.create({ cwd: "", chat: true, prompt: "Мой кот Барсик", model: "m", title: "Кот" });
    await settled(manager, a.id);
    llm.reply({ toolCalls: [{ name: "chats_search", args: { query: "Барсик" } }] }, { text: ["Нашёл."] });
    const b = await manager.create({ cwd: "", chat: true, prompt: "Как зовут моего кота Барсик?", model: "m", title: "Вопрос" });
    await settled(manager, b.id);
    const result = toolText(llm.calls[2]!.messages.at(-1));
    expect(result).toContain(`id ${a.id}, message 1`);
    expect(result).not.toContain(b.id);
    // Both are in the index; the tool leaves the current one out.
    expect((await chatIndex.search("Барсик")).length).toBe(2);
    await manager.delete(a.id);
    expect((await chatIndex.search("Барсик")).map((h) => h.chatId)).toEqual([b.id]);
    const db = new Database(join(root, "memory.sqlite"), { readonly: true });
    expect(db.query("SELECT count(*) AS n FROM chunks WHERE chat_id = ?").get(a.id)).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM words WHERE words MATCH ?").get('"барсик"')).toEqual({ n: 1 });
    db.close();
  });

  test("at start the index follows the session files: chats deleted meanwhile go, new ones come in", async () => {
    const sessions = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const first = setup({ store: sessions });
    const a = await first.manager.create({ cwd: "", chat: true, prompt: "про яблоки", model: "m", title: "Яблоки" });
    await settled(first.manager, a.id);
    const b = await first.manager.create({ cwd: "", chat: true, prompt: "про груши", model: "m", title: "Груши" });
    await settled(first.manager, b.id);
    await first.manager.shutdown();
    first.chatIndex.close();
    // While the daemon is down: b's file goes, an old index of another daemon knows a chat c, and a gets a message.
    await sessions.delete(b.id);
    const stale = new ChatIndex(join(root, "memory.sqlite"));
    stale.update(chat("c", "Сливы", [user("про сливы")]));
    stale.close();
    const records = await sessions.load();
    const ra = records.find((r) => r.id === a.id)!;
    ra.messages.push(user("и про вишни"));
    await sessions.save(ra);
    const second = setup({ store: sessions });
    await second.manager.restore();
    expect((await second.chatIndex.search("груши")).length).toBe(0);
    expect((await second.chatIndex.search("сливы")).length).toBe(0);
    expect((await second.chatIndex.search("вишни")).map((h) => h.chatId)).toEqual([a.id]);
    expect(second.chatIndex.stats().chats).toBe(1);
  });
});

describe("the tools", () => {
  const host = (index: ChatIndex, chats: IndexedChat[]) => ({
    chatIndex: index,
    chatOf: (id: string) => chats.find((c) => c.id === id),
  });

  test("limits: at most 6 pieces of 600 characters, 4000 in all; chat_read a window within 6000", async () => {
    const index = makeIndex();
    const chats: IndexedChat[] = [];
    for (let i = 0; i < 12; i++) {
      const c = chat(`c${i}`, `Чат ${i}`, Array.from({ length: 30 }, (_, k) => (k % 2 ? assistant : user)(`отпуск ${"очень длинный текст про отпуск ".repeat(30)} ${k}`)));
      chats.push(c);
      index.update(c);
    }
    const search = createChatsSearchTool(host(index, chats), "c0");
    const r = await search.execute("t", { query: "отпуск" });
    const text = (r.content[0] as { text: string }).text;
    expect(r.details.chatHits.length).toBeLessThanOrEqual(6);
    expect(r.details.chatHits.every((h) => h.text.length <= HIT_CHARS && h.chatId !== "c0")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(SEARCH_OUTPUT_CHARS + 200);
    const read = createChatReadTool(host(index, chats), "c0");
    const out = await read.execute("t", { id: "c3", around: 15 });
    const body = (out.content[0] as { text: string }).text;
    expect(body.length).toBeLessThanOrEqual(READ_OUTPUT_CHARS + 300);
    expect(body).toContain("#15 ");
    expect(body).toContain("[More with chat_read");
    expect(out.details.chatRead).toEqual({ chatId: "c3", title: "Чат 3" });
    // One huge message is cut.
    const huge = chat("h", "Огромный", [user("x".repeat(10_000))]);
    const hugeOut = await createChatReadTool(host(index, [huge]), "c0").execute("t", { id: "h" });
    expect((hugeOut.content[0] as { text: string }).text.length).toBeLessThan(READ_MESSAGE_CHARS + 300);
    // The current chat, an unknown one, bad dates: errors the model can act on.
    await expect(read.execute("t", { id: "c0" })).rejects.toThrow("current chat");
    await expect(read.execute("t", { id: "nope" })).rejects.toThrow("no chat");
    await expect(search.execute("t", { query: "отпуск", from: "29.11.2026" })).rejects.toThrow("YYYY-MM-DD");
    await expect(search.execute("t", { query: " " })).rejects.toThrow("empty");
  });

  test("dates narrow the search", async () => {
    const index = makeIndex();
    const day = (s: string) => new Date(`${s}T12:00:00`).getTime();
    const chats = [chat("a", "Осень", [user("отпуск осенью", day("2026-10-10"))]), chat("b", "Зима", [user("отпуск зимой", day("2026-11-20"))])];
    for (const c of chats) index.update(c);
    const search = createChatsSearchTool(host(index, chats), "x");
    const r = await search.execute("t", { query: "отпуск", from: "2026-11-01", to: "2026-11-20" });
    expect(r.details.chatHits.map((h) => h.chatId)).toEqual(["b"]);
    const none = await search.execute("t", { query: "отпуск", to: "2026-01-01" });
    expect((none.content[0] as { text: string }).text).toContain("Nothing found");
  });
});

describe("MEM-128 open questions", () => {
  test("memory_write mode project: this project's line replaced without a read, others kept; added when missing", async () => {
    const store = new MemoryStore(join(root, "memory"));
    store.write("projects.md", "# Projects\n\n- `/a` a: old\n- `/b` b: keep\n");
    const [, write] = createMemoryTools(store, "/a");
    const r = await write.execute("t", { file: "projects", mode: "project", content: "Code Gremlin agent; read SPEC.md" } as never);
    expect(r.details.memory).toEqual({ file: "projects.md", mode: "project", text: "Code Gremlin agent; read SPEC.md" });
    expect(store.read("projects.md")).toBe("# Projects\n\n- `/a` Code Gremlin agent; read SPEC.md\n- `/b` b: keep\n");
    // The whole line given: its mark and path are not doubled.
    await write.execute("t", { file: "projects", mode: "project", content: "- `/a` agent, see docs/" } as never);
    expect(store.read("projects.md")).toContain("- `/a` agent, see docs/\n- `/b`");
    const [, other] = createMemoryTools(store, "/c");
    await other.execute("t", { file: "projects", mode: "project", content: "new one" } as never);
    expect(store.read("projects.md").trimEnd().split("\n").at(-1)).toBe("- `/c` new one");
    // No project (a chat), the wrong file, too long: refused.
    const [, chatWrite] = createMemoryTools(store);
    await expect(chatWrite.execute("t", { file: "projects", mode: "project", content: "x" } as never)).rejects.toThrow("needs a session in a project");
    await expect(write.execute("t", { file: "owner", mode: "project", content: "x" } as never)).rejects.toThrow('writes file "projects"');
    await expect(write.execute("t", { file: "projects", mode: "project", content: "x".repeat(600) } as never)).rejects.toThrow("over its limit");
    // The schema offers the mode only with a project.
    expect(JSON.stringify(write.parameters)).toContain("project");
    expect(JSON.stringify(chatWrite.parameters)).not.toContain('"project"');
  });

  test("a code session's prompt tells to use mode project", () => {
    const prompt = systemPromptBuilder()({ cwd: "/w", memory: "digest" });
    expect(prompt).toContain('mode "project"');
  });

  test("owner.md headings sit below the prompt's sections; code fences stay", () => {
    expect(demoteHeadings("# Owner\n## Work\ntext\n```\n# not a heading\n```\n###### deep")).toBe("### Owner\n#### Work\ntext\n```\n# not a heading\n```\n###### deep");
    const digest = chatDigest({ owner: "# Обо мне\n\n- Влад\n\n## Работа\n\n- Code Gremlin", chats: [], window: 32768 });
    expect(digest).toContain("## About the owner (owner.md)\n\n### Обо мне\n\n- Влад\n\n#### Работа");
    expect(digest).not.toMatch(/^#{1,2} Обо мне/m);
  });
});

describe("meaning threshold", () => {
  test("a piece far from the query is not found by meaning", async () => {
    const { embedder } = embeddingServer();
    const index = makeIndex(embedder);
    index.update(chat("a", "Машины", [user("Какую машину купить?")]));
    index.update(chat("b", "Кошки", [user("Чем кормить кошку?")]));
    await index.idle();
    expect((await index.search("кот")).map((h) => h.chatId)).toEqual(["b"]);
    expect(await index.search("погода")).toEqual([]);
  });
});

describe("codex round 1", () => {
  test("chat_read: the asked message is always shown, so a «more» hint moves on", async () => {
    const index = makeIndex();
    const long = chat("l", "Длинный", Array.from({ length: 12 }, (_, k) => user(`${k + 1} ${"слово ".repeat(330)}`)));
    const read = createChatReadTool({ chatIndex: index, chatOf: (id) => (id === "l" ? long : undefined) }, "x");
    const first = (await read.execute("t", { id: "l" })).content[0] as { text: string };
    const next = Number(/later: around (\d+)/.exec(first.text)![1]);
    const second = (await read.execute("t", { id: "l", around: next })).content[0] as { text: string };
    expect(second.text).toContain(`#${next} user`);
    expect(Number(/later: around (\d+)/.exec(second.text)![1])).toBeGreaterThan(next);
  });

  test("reasoning in the text is not indexed; a link in the index's place is not opened", async () => {
    const { symlinkSync, writeFileSync } = await import("node:fs");
    const other = join(root, "other.sqlite");
    writeFileSync(other, "");
    symlinkSync(other, join(root, "memory.sqlite"));
    const index = makeIndex();
    index.update(chat("a", "A", [assistant("<think>секретное рассуждение</think>Ответ про яблоки")]));
    expect(await index.search("рассуждение")).toEqual([]);
    expect((await index.search("яблоки")).length).toBe(1);
    expect((await Bun.file(other).text())).toBe("");
  });

  test("embeddings never follow a redirect", async () => {
    const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ data: [{ index: 0, embedding: [1] }] }) });
    servers.push(target);
    const redirect = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${target.port}/v1/embeddings` } }) });
    servers.push(redirect);
    await expect(requestEmbeddings(`http://127.0.0.1:${redirect.port}/v1`, "m", ["текст"])).rejects.toThrow("HTTP 307");
  });
});

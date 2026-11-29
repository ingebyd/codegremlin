// DaemonClient and the agent's memory against a real daemon (MEM-128): a `memory_write` call carries what it saved
// (the «Запомнил: …» line), and the context has the memory's share.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DaemonClient } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let d: TestDaemon;
let c: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
  d = await startDaemon(home, 0, undefined, { memory: true, chatIndex: true });
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
});

afterEach(async () => {
  c.stop();
  await d.stop();
  await home.dispose();
});

const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

test("a memory write reaches its tool call with what it saved; the context counts the memory", async () => {
  d.llm.reply({ toolCalls: [{ name: "memory_write", args: { file: "owner", content: "- Likes tea" } }] }, { text: ["Saved."] });
  const id = await c.create({ chat: true, cwd: "", prompt: "remember: I like tea" });
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");
  const call = Object.values(t.transcript!.toolCalls).find((x) => x.name === "memory_write");
  expect(call?.memory).toEqual({ file: "owner.md", mode: "append", text: "- Likes tea" });
  expect(await readFile(join(home.home, "memory", "owner.md"), "utf8")).toBe("- Likes tea\n");
  expect(session(c.getState(), id)?.context?.memory).toBeGreaterThan(0);
});

test("chats_search and chat_read reach their tool calls; memory settings and the index state (MEM-129)", async () => {
  const first = await c.create({ chat: true, cwd: "", prompt: "Расскажи про кошку породы мейн-кун" });
  await waitFor(c, (s) => session(s, first)?.status === "done", "first done");
  d.llm.reply({ toolCalls: [{ name: "chats_search", args: { query: "кошка" } }] }, { toolCalls: [{ name: "chat_read", args: { id: first, around: 1 } }] }, { text: ["Found."] });
  const id = await c.create({ chat: true, cwd: "", prompt: "что я спрашивал про кошку?" });
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");
  const calls = Object.values(t.transcript!.toolCalls);
  const search = calls.find((x) => x.name === "chats_search");
  expect(search?.chatHits?.map((h) => [h.chatId, h.message, h.role])).toEqual([[first, 1, "user"]]);
  expect(calls.find((x) => x.name === "chat_read")?.chatRead?.chatId).toBe(first);
  const state = await c.memorySettings();
  expect(state.settings).toEqual({ embeddings: null });
  expect(state.index).toMatchObject({ chats: 2, vectors: 0 });
  await expect(c.memorySettings({ embeddings: { connectionId: "nope", modelId: "e" } })).rejects.toMatchObject({ error: { code: "memory_settings_invalid", params: { field: "connectionId" } } });
  const set = await c.memorySettings({ embeddings: { connectionId: "local", modelId: "embed" } });
  expect(set.settings).toEqual({ embeddings: { connectionId: "local", modelId: "embed" } });
  expect(c.getState().memory.settings?.embeddings?.modelId).toBe("embed");
  expect((await c.reindexMemory()).index?.chats).toBe(2);
});

test("memory.file reads and replaces a memory file; a write over a newer one is refused (MEM-130)", async () => {
  const empty = await c.memoryFile("owner.md");
  expect(empty).toMatchObject({ file: "owner.md", text: "", revision: "", limit: 8000, dir: join(home.home, "memory") });
  const saved = await c.memoryFile("owner.md", { content: "- Пишет по-русски", revision: empty.revision });
  expect(saved.text).toBe("- Пишет по-русски\n");
  expect(await readFile(join(home.home, "memory", "owner.md"), "utf8")).toBe("- Пишет по-русски\n");
  await expect(c.memoryFile("owner.md", { content: "x", revision: empty.revision })).rejects.toMatchObject({ error: { code: "memory_file_conflict" } });
  await expect(c.memoryFile("owner.md", { content: "a".repeat(9000) })).rejects.toMatchObject({ error: { code: "memory_file_too_long", params: { limit: 8000 } } });
});

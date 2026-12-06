// DaemonClient's context compaction (M6): `compact`, the settings, the failure state and the transcript entry.
import { afterEach, describe, expect, test } from "bun:test";
import { OpenRouter } from "@code-gremlin/daemon/src/compaction/openrouter.ts";
import { MemoryKeyStore } from "@code-gremlin/daemon/src/keystore.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DaemonClient } from "./client.ts";
import { TEST_TOKEN, deferred, makeHome, startDaemon, waitFor, type DaemonOptions, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await d?.stop();
  await home?.dispose();
  d = home = undefined;
});

async function connect(opts: DaemonOptions = {}) {
  home = await makeHome();
  d = await startDaemon(home, 0, undefined, opts);
  const c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  clients.push(c);
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return c;
}

describe("compaction in the client", () => {
  test("compact resolves; the transcript gets the bar; settings come with init and follow changes", async () => {
    const c = await connect();
    expect(c.getState().compaction).toEqual({ settings: { threshold: 80, method: "summary" }, failed: {}, openRouterKey: false });
    d!.llm.reply({ text: ["First answer."] });
    const id = await c.create({ cwd: home!.project, inPlace: true, prompt: `first task\n${"Some context for the task. ".repeat(60)}` });
    await waitFor(c, (s) => s.sessions.find((x) => x.id === id)?.status === "done", "done");
    await c.open(id);
    // The next request of the fake is the summary.
    d!.llm.reply({ text: ["SUMMARY from the client test."] });
    const info = await c.compact(id);
    expect(info).toMatchObject({ trigger: "manual", method: "summary", summary: "SUMMARY from the client test.", kept: 1, summarized: 1 });
    await waitFor(c, (s) => s.transcript?.messages.some((m) => m.role === "compaction") === true, "bar in the transcript");
    expect(c.getState().transcript!.messages.map((m) => m.role)).toEqual(["user", "assistant", "compaction"]);
    expect(c.getState().sessions.find((x) => x.id === id)!.compacting).toBeUndefined();

    expect(await c.compactionSettings({ threshold: 70 })).toEqual({ threshold: 70, method: "summary" });
    expect(c.getState().compaction.settings).toEqual({ threshold: 70, method: "summary" });
    expect(await c.compactionSettings()).toEqual({ threshold: 70, method: "summary" });
    await expect(c.compactionSettings({ threshold: 1 })).rejects.toMatchObject({ command: "compaction.settings", error: { code: "compaction_settings_invalid", params: { field: "threshold" } } });
  });

  test("a manual compaction waiting for the connection's slot is queued in the session's state (POLISH-069)", async () => {
    const c = await connect({ maxConcurrent: 1 });
    d!.llm.reply({ text: ["First answer."] });
    const a = await c.create({ cwd: home!.project, inPlace: true, prompt: `first task\n${"Some context for the task. ".repeat(60)}` });
    await waitFor(c, (s) => s.sessions.find((x) => x.id === a)?.status === "done", "done");
    // Another session holds the only slot.
    const gate = deferred();
    d!.llm.reply({ text: ["Busy."], gate: gate.promise });
    const b = await c.create({ cwd: home!.project, inPlace: true, prompt: "busy task" });
    await d!.llm.waitForCall(2);
    const compacted = c.compact(a);
    await waitFor(c, (s) => s.sessions.find((x) => x.id === a)?.compacting?.queued === true, "queued");
    expect(c.getState().sessions.find((x) => x.id === a)!.compacting).toMatchObject({ trigger: "manual", method: "summary", queued: true });
    d!.llm.reply({ text: ["SUMMARY after the queue."] });
    gate.resolve();
    expect(await compacted).toMatchObject({ summary: "SUMMARY after the queue." });
    await waitFor(c, (s) => s.sessions.find((x) => x.id === b)?.status === "done", "b done");
    expect(c.getState().sessions.find((x) => x.id === a)!.compacting).toBeUndefined();
  });

  test("a failed compaction rejects by code and stays in state until the next one starts", async () => {
    const c = await connect();
    d!.llm.reply({ text: ["First answer."] });
    const id = await c.create({ cwd: home!.project, inPlace: true, prompt: `first task\n${"Some context for the task. ".repeat(60)}` });
    await waitFor(c, (s) => s.sessions.find((x) => x.id === id)?.status === "done", "done");
    d!.llm.reply({ error: "500 summary server error" });
    await expect(c.compact(id)).rejects.toMatchObject({ command: "compact", error: { code: "compaction_failed", params: { reason: "llm_error" } } });
    await waitFor(c, (s) => Object.hasOwn(s.compaction.failed, id), "failure in state");
    expect(c.getState().compaction.failed[id]).toMatchObject({ trigger: "manual", method: "summary", error: { code: "compaction_failed" } });
    d!.llm.reply({ text: ["SUMMARY."] });
    await c.compact(id);
    expect(c.getState().compaction.failed).toEqual({});
    await expect(c.compact("nope")).rejects.toMatchObject({ error: { code: "unknown_session" } });
  });
});

describe("a result the model got cut (COMPACT-063)", () => {
  test("live: the open transcript's result and its call get `truncated`; after a reopen it comes with the snapshot", async () => {
    const c = await connect();
    const text = Array.from({ length: 400 }, (_, i) => `line ${i + 1}: some measurement, latency 123 ms, buffer 12 KB, ok`).join("\n");
    await writeFile(join(home!.project, "big.txt"), text);
    d!.llm.reply({ toolCalls: [{ name: "read", args: { path: "big.txt" } }] }, { text: ["read it"] });
    const id = await c.create({ cwd: home!.project, inPlace: true, prompt: "read big.txt" });
    await c.open(id);
    await waitFor(c, (s) => s.sessions.find((x) => x.id === id)?.status === "done", "done");
    const call = () => Object.values(c.getState().transcript!.toolCalls).find((x) => x.name === "read")!;
    await waitFor(c, () => call()?.truncated !== undefined, "truncated on the call");
    const live = call().truncated!;
    expect(live).toMatchObject({ window: 8192, removedImages: 0 });
    expect(live.removedChars).toBeGreaterThan(0);
    // The user still gets the whole result.
    expect(call().result).toContain("line 400:");
    expect(call().result).toContain("line 200:");
    const msg = c.getState().transcript!.messages.find((m) => m.role === "toolResult");
    expect(msg).toMatchObject({ truncated: live });
    // A fresh client gets it from the snapshot.
    const other = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(other);
    other.start();
    await waitFor(other, (s) => s.connection.status === "connected", "connected");
    await other.open(id);
    await waitFor(other, (s) => s.transcript?.status === "ready", "opened");
    const again = Object.values(other.getState().transcript!.toolCalls).find((x) => x.name === "read")!;
    expect(again.truncated).toEqual(live);
  });
});

describe("the OpenRouter key and the jev method in the client (COMPACT-058)", () => {
  const KEY = "sk-or-v1-client-test-secret";

  test("set, test, delete: the client learns whether there is a key, never the key", async () => {
    const requests: { auth: string | null; body: Record<string, unknown> }[] = [];
    const fetchFake = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push({ auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ answers: { ok: { noul: 0.97 } } }), { status: 200 });
    }) as typeof fetch;
    const openRouter = new OpenRouter(new MemoryKeyStore(), { fetch: fetchFake });
    const c = await connect({ openRouter });
    const other = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(other);
    other.start();
    await waitFor(other, (s) => s.connection.status === "connected", "second client");
    expect(c.getState().compaction.openRouterKey).toBe(false);
    expect(await c.openRouterKey()).toBe(false);
    expect(await c.testOpenRouterKey()).toEqual({ ok: false, error: { code: "openrouter_no_key" } });
    expect(requests).toHaveLength(0);

    // A key checked before it is stored.
    expect(await c.testOpenRouterKey(KEY)).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(requests[0]!.body.provider).toEqual({ zdr: true, data_collection: "deny" });

    expect(await c.setOpenRouterKey(KEY)).toBe(true);
    expect(c.getState().compaction.openRouterKey).toBe(true);
    await waitFor(other, (s) => s.compaction.openRouterKey === true, "broadcast to the other client");
    expect(await c.openRouterKey()).toBe(true);
    expect(await c.testOpenRouterKey()).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.auth).toBe(`Bearer ${KEY}`);

    await expect(c.setOpenRouterKey("  ")).rejects.toMatchObject({ command: "openrouter.key.set", error: { code: "openrouter_key_invalid" } });
    expect(await c.deleteOpenRouterKey()).toBe(false);
    await waitFor(other, (s) => s.compaction.openRouterKey === false, "deleted for the other client");
    expect(JSON.stringify(c.getState())).not.toContain(KEY);
    expect(JSON.stringify(other.getState())).not.toContain(KEY);
  });

  test("a jev compaction without a key falls back to the summary, by code", async () => {
    const c = await connect();
    expect(await c.compactionSettings({ method: "jev" })).toEqual({ threshold: 80, method: "jev" });
    d!.llm.reply({ text: ["First answer."] });
    const id = await c.create({ cwd: home!.project, inPlace: true, prompt: `first task\n${"Some context for the task. ".repeat(60)}` });
    await waitFor(c, (s) => s.sessions.find((x) => x.id === id)?.status === "done", "done");
    d!.llm.reply({ text: ["SUMMARY after the fallback."] });
    const info = await c.compact(id);
    expect(info).toMatchObject({ method: "summary", summary: "SUMMARY after the fallback.", fallback: { from: "jev", error: { code: "openrouter_no_key" } } });
    await expect(c.compactionSettings({ method: "magic" as "jev" })).rejects.toMatchObject({ error: { code: "compaction_settings_invalid", params: { field: "method" } } });

    // The summary fails too: the failure keeps why Jev was not used.
    await c.open(id);
    d!.llm.reply({ text: ["Second answer."] });
    c.prompt(id, `second task\n${"More context. ".repeat(60)}`);
    await waitFor(c, (s) => JSON.stringify(s.transcript?.messages ?? []).includes("Second answer.") && s.sessions.find((x) => x.id === id)?.status === "done", "done again");
    d!.llm.reply({ error: "500 summary server error" });
    await expect(c.compact(id)).rejects.toMatchObject({ error: { code: "compaction_failed", params: { method: "summary", reason: "llm_error" } } });
    await waitFor(c, (s) => Object.hasOwn(s.compaction.failed, id), "failure in state");
    expect(c.getState().compaction.failed[id]).toMatchObject({ method: "jev", fallback: { from: "jev", error: { code: "openrouter_no_key" } } });
  });
});

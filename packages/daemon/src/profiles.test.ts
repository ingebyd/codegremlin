// Model profiles (SPEC 4.3, CONN-036): rules, the model they build, `config.json`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import type { ConnectionConfig } from "./connections.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { DEFAULT_CONTEXT_WINDOW } from "./models.ts";
import type { DaemonError } from "./errors.ts";
import { LOCAL_COMPAT, ProfileRegistry, applyProfileInput, parseProfiles, profileDefaults, profiledModel } from "./profiles.ts";
import { systemPromptBuilder } from "./prompts/index.ts";

const lm: ConnectionConfig = { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1" };
const claude: ConnectionConfig = { id: "claude", type: "anthropic" };
const openai: ConnectionConfig = { id: "oa", type: "openai" };

describe("profiledModel", () => {
  test("no profile: the model CONN-034 built, defaults for the run", () => {
    const { model, run } = profiledModel(lm, "qwen", undefined, 65536);
    expect(model).toMatchObject({ api: "openai-completions", contextWindow: 65536, maxTokens: 8192, reasoning: false });
    expect(model.compat).toMatchObject({ supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStore: false, supportsStrictMode: false, maxTokensField: "max_tokens" });
    expect(run).toEqual({ reasoning: false, editMode: "edit", cacheRetention: "short" });
    // Every flag explicit, as `profileDefaults` shows them; LM Studio asks for usage in streaming (COMPACT-062).
    // A local Chat never sends `prompt_cache_key`, whatever its URL (POLISH-072).
    expect(model.compat).toEqual({ ...LOCAL_COMPAT.chat, supportsUsageInStreaming: true, sendPromptCacheKey: false });
    expect(profiledModel(lm, "qwen", { format: "responses" }).model.compat).toEqual(LOCAL_COMPAT.responses);
    expect(profiledModel(lm, "qwen", undefined).model.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  test("every field lands on the model or the run", () => {
    const { model, run } = profiledModel(
      lm,
      "qwen",
      {
        contextWindow: 131072,
        maxTokens: 4000,
        temperature: 0.3,
        reasoning: true,
        editMode: "write",
        compat: { supportsDeveloperRole: true, thinkingFormat: "qwen-chat-template", sendSessionIdHeader: true },
      },
      65536,
    );
    // The reply length is the run's; the model's ceiling holds it plus pi's thinking budget.
    expect(model).toMatchObject({ contextWindow: 131072, maxTokens: 4000 + 8192, reasoning: true });
    expect(profiledModel(lm, "qwen", { maxTokens: 20000 }).model.maxTokens).toBe(20000);
    // The format's flags only; the profile's own win over the defaults, the rest stay.
    expect(model.compat).toMatchObject({ supportsDeveloperRole: true, thinkingFormat: "qwen-chat-template", supportsStore: false, maxTokensField: "max_tokens" });
    expect(model.compat).not.toHaveProperty("sendSessionIdHeader");
    expect(run).toEqual({ temperature: 0.3, maxTokens: 4000, reasoning: true, editMode: "write", cacheRetention: "short" });
  });

  test("the format override picks the API; one the type does not allow is ignored", () => {
    expect(profiledModel(lm, "qwen", { format: "responses" }).model.api).toBe("openai-responses");
    const messages = profiledModel(lm, "qwen", { format: "messages", compat: { supportsEagerToolInputStreaming: true } }).model;
    expect(messages).toMatchObject({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:1234" });
    expect(messages.compat).toMatchObject({ supportsEagerToolInputStreaming: true, supportsLongCacheRetention: false });
    // A profile saved before the connection became Anthropic.
    expect(profiledModel(claude, "claude-sonnet-4-5", { format: "chat" }).model.api).toBe("anthropic-messages");
  });

  test("a thinking format that switches thinking needs the capability to say off", () => {
    const off = profiledModel(lm, "qwen", { compat: { thinkingFormat: "qwen-chat-template" } });
    expect(off.model.reasoning).toBe(true);
    expect(off.run.reasoning).toBe(false);
    expect(profiledModel(lm, "qwen", { compat: { thinkingFormat: "openai" } }).model.reasoning).toBe(false);
    // An explicit "off" in Responses or Messages also makes pi send it (effort `none`, thinking disabled).
    expect(profiledModel(lm, "qwen", { format: "responses", reasoning: false }).model.reasoning).toBe(true);
    expect(profiledModel(lm, "qwen", { format: "messages" }).model.reasoning).toBe(false);
    // Local Messages with thinking: the reply keeps its length next to the budget.
    expect(profiledModel(lm, "qwen", { format: "messages", reasoning: true, maxTokens: 4096 }).model.maxTokens).toBe(4096 + 8192);
    expect(profiledModel(lm, "qwen", { reasoning: true, compat: { supportsReasoningEffort: true } }).model.maxTokens).toBe(8192 + 8192);
  });

  test("a short reply with thinking on still leaves room for the thinking budget", () => {
    const { model, run } = profiledModel(claude, "claude-sonnet-4-5", { maxTokens: 1024, reasoning: true });
    expect(run.maxTokens).toBe(1024);
    expect(model.maxTokens).toBeGreaterThan(1024);
    // pi fits the reply plus the `medium` budget (8192) under the model's ceiling (`adjustMaxTokensForThinking`).
    expect(model.maxTokens).toBeGreaterThanOrEqual(run.maxTokens! + 8192);
  });

  test("a catalog model keeps its own reasoning flag; the profile sizes still apply", () => {
    const { model, run } = profiledModel(claude, "claude-sonnet-4-5", { contextWindow: 100000, reasoning: true });
    expect(model).toMatchObject({ api: "anthropic-messages", contextWindow: 100000, reasoning: true });
    expect(run.reasoning).toBe(true);
    expect(() => profiledModel(claude, "no-such-model", {})).toThrow();
  });
});

describe("profileDefaults", () => {
  test("local: the reported context, 8192 tokens, every format's flags off", () => {
    const d = profileDefaults(lm, "qwen", 65536);
    expect(d).toMatchObject({ contextWindow: 65536, maxTokens: 8192, temperature: null, reasoning: false, editMode: "edit", format: "chat", formats: ["chat", "responses", "messages"] });
    expect(d.compat).toEqual({ ...LOCAL_COMPAT, chat: { ...LOCAL_COMPAT.chat, supportsUsageInStreaming: true } });
    expect(LOCAL_COMPAT.chat.supportsUsageInStreaming).toBe(false);
    expect(d).not.toHaveProperty("maxTokensLimit");
    expect(profileDefaults({ ...lm, format: "responses" }, "qwen").format).toBe("responses");
  });

  test("cloud: the catalog's sizes (pi's cap on the reply) and its format's flags", () => {
    const d = profileDefaults(claude, "claude-sonnet-4-5");
    expect(d.formats).toEqual(["messages"]);
    expect(d.maxTokens).toBeLessThanOrEqual(32000);
    expect(d.maxTokensLimit).toBeGreaterThanOrEqual(d.maxTokens);
    expect(d.contextWindow).toBeGreaterThan(100000);
    expect(Object.keys(d.compat)).toEqual(["messages"]);
    expect(Object.keys(profileDefaults(openai, "gpt-5").compat)).toEqual(["responses"]);
  });
});

describe("applyProfileInput", () => {
  test("sets, keeps and clears fields; null clears a flag or all of them", () => {
    let p = applyProfileInput(lm, {}, { temperature: 0.7, maxTokens: 1024, compat: { supportsStore: true, maxTokensField: "max_completion_tokens" } });
    expect(p).toEqual({ temperature: 0.7, maxTokens: 1024, compat: { supportsStore: true, maxTokensField: "max_completion_tokens" } });
    p = applyProfileInput(lm, p, { temperature: null, compat: { supportsStore: null } });
    expect(p).toEqual({ maxTokens: 1024, compat: { maxTokensField: "max_completion_tokens" } });
    p = applyProfileInput(lm, p, { compat: null, maxTokens: null, editMode: "write" });
    expect(p).toEqual({ editMode: "write" });
    expect(applyProfileInput(lm, p, { editMode: null })).toEqual({});
  });

  test("a wrong field names itself", () => {
    const bad: [Record<string, unknown>, Record<string, string>][] = [
      [{ contextWindow: 0 }, { field: "contextWindow" }],
      [{ maxTokens: 1.5 }, { field: "maxTokens" }],
      [{ temperature: 3 }, { field: "temperature" }],
      [{ temperature: "hot" }, { field: "temperature" }],
      [{ reasoning: "yes" }, { field: "reasoning" }],
      [{ editMode: "patch" }, { field: "editMode" }],
      [{ format: "xml" }, { field: "format" }],
      [{ compat: [] }, { field: "compat" }],
      [{ compat: { madeUp: true } }, { field: "compat.madeUp" }],
      [{ compat: { supportsStore: "yes" } }, { field: "compat.supportsStore" }],
      [{ compat: { thinkingFormat: "nope" } }, { field: "compat.thinkingFormat" }],
    ];
    for (const [changes, params] of bad) {
      expect(() => applyProfileInput(lm, {}, changes as never)).toThrow(expect.objectContaining({ code: "profile_invalid", params }));
    }
    expect(() => applyProfileInput(claude, { temperature: 0.2 }, { reasoning: true })).toThrow(
      expect.objectContaining({ code: "profile_invalid", params: { field: "reasoning", conflict: "temperature" } }),
    );
    expect(applyProfileInput(lm, {}, { format: "responses", reasoning: true, temperature: 0.2 })).toEqual({ format: "responses", reasoning: true, temperature: 0.2 });
    // Chat in the `openai` thinking format cannot ask for reasoning without `reasoning_effort`.
    expect(() => applyProfileInput(lm, {}, { reasoning: true })).toThrow(
      expect.objectContaining({ code: "profile_invalid", params: { field: "reasoning", conflict: "compat.supportsReasoningEffort" } }),
    );
    expect(() => applyProfileInput(lm, { reasoning: true, compat: { supportsReasoningEffort: true } }, { compat: { supportsReasoningEffort: null } })).toThrow(
      expect.objectContaining({ params: { field: "compat", conflict: "compat.supportsReasoningEffort" } }),
    );
    expect(applyProfileInput(lm, {}, { reasoning: true, compat: { thinkingFormat: "qwen" } })).toEqual({ reasoning: true, compat: { thinkingFormat: "qwen" } });
    expect(() => applyProfileInput(claude, {}, { format: "chat" })).toThrow(
      expect.objectContaining({ code: "profile_invalid", params: { field: "format", type: "anthropic" } }),
    );
  });
});

test("parseProfiles drops broken entries and fields with warnings", () => {
  const { profiles, warnings } = parseProfiles(
    {
      profiles: [
        { connectionId: "lm", modelId: "qwen", temperature: 0.2, editMode: "write", compat: { supportsStore: true, bogus: 1 } },
        { connectionId: "lm", modelId: "qwen", temperature: 1 },
        { modelId: "x" },
        { connectionId: "lm", modelId: "y", temperature: 9 },
      ],
    },
    "config.json",
  );
  expect(profiles).toEqual([{ connectionId: "lm", modelId: "qwen", profile: { temperature: 0.2, editMode: "write", compat: { supportsStore: true } } }]);
  expect(warnings).toHaveLength(4);
  expect(parseProfiles({ profiles: 3 }, "c").warnings).toHaveLength(1);
});

describe("prompt cache retention (CONN-044)", () => {
  const router: ConnectionConfig = { id: "or", type: "openai-compatible", url: "https://openrouter.ai/api/v1" };
  const tunnel: ConnectionConfig = { id: "t", type: "openai-compatible", url: "http://127.0.0.1:8000/v1", kind: "cloud" };

  test("cloud runs default to short; local ones get no cloud cache, whatever a profile says", () => {
    expect(profiledModel(claude, "claude-sonnet-4-5", undefined).run.cacheRetention).toBe("short");
    expect(profiledModel(openai, "gpt-5", undefined).run.cacheRetention).toBe("short");
    expect(profiledModel(router, "x/y", undefined).run.cacheRetention).toBe("short");
    expect(profiledModel(tunnel, "x", undefined).run.cacheRetention).toBe("short");
    expect(profiledModel(claude, "claude-sonnet-4-5", { cacheRetention: "long" }).run.cacheRetention).toBe("long");
    expect(profiledModel(openai, "gpt-5", { cacheRetention: "none" }).run.cacheRetention).toBe("none");
    // Local: pi's `short` with the local flags sends only the session key (Responses, LM Studio's own
    // cache) and no retention; Messages gets no `cache_control`. A profile left from when the connection
    // was cloud changes nothing.
    expect(profiledModel(lm, "qwen", { cacheRetention: "long" }).run.cacheRetention).toBe("short");
    expect(profiledModel(lm, "qwen", { cacheRetention: "long", format: "responses" }).run.cacheRetention).toBe("short");
    expect(profiledModel(lm, "qwen", { cacheRetention: "long", format: "messages" }).run.cacheRetention).toBe("none");
    expect(profiledModel(lm, "qwen", { format: "responses" }).model.compat).toMatchObject({ supportsLongCacheRetention: false, sendSessionIdHeader: false });
    expect(profiledModel({ ...router, kind: "local" }, "x", { cacheRetention: "long", format: "messages" }).run.cacheRetention).toBe("none");
  });

  test("Claude on OpenRouter's Chat gets Anthropic markers; other models and local servers do not", () => {
    expect(profiledModel(router, "anthropic/claude-sonnet-4.5", undefined).model.compat).toMatchObject({ cacheControlFormat: "anthropic" });
    // With a compat flag of the profile the local defaults stay (usage in streaming off).
    expect(profiledModel(router, "anthropic/claude-sonnet-4.5", { compat: { requiresToolResultName: true } }).model.compat).toEqual({
      ...LOCAL_COMPAT.chat,
      supportsUsageInStreaming: true,
      requiresToolResultName: true,
      cacheControlFormat: "anthropic",
      sendPromptCacheKey: true,
    });
    expect(profiledModel(lm, "qwen", { compat: { requiresToolResultName: true } }).model.compat).toEqual({
      ...LOCAL_COMPAT.chat,
      supportsUsageInStreaming: true,
      requiresToolResultName: true,
      sendPromptCacheKey: false,
    });
    expect(profiledModel(router, "openai/gpt-5", undefined).model.compat).not.toHaveProperty("cacheControlFormat");
    expect(profiledModel({ ...router, format: "responses" }, "anthropic/claude-sonnet-4.5", undefined).model.compat).not.toHaveProperty("cacheControlFormat");
    expect(profiledModel({ ...router, kind: "local" }, "anthropic/claude-sonnet-4.5", undefined).model.compat).not.toHaveProperty("cacheControlFormat");
  });

  test("a cloud OpenAI-compatible Chat, LM Studio and llama.app ask for usage in streaming by default; other local ones do not", () => {
    expect(profiledModel(router, "x/y", undefined).model.compat).toMatchObject({ supportsUsageInStreaming: true });
    expect(profiledModel(tunnel, "x", undefined).model.compat).toMatchObject({ supportsUsageInStreaming: true });
    expect(profiledModel(router, "x/y", { compat: { supportsUsageInStreaming: false } }).model.compat).toMatchObject({ supportsUsageInStreaming: false });
    // LM Studio and llama.app send usage in a Chat stream (COMPACT-062): the compaction threshold needs the server's counts.
    expect(profiledModel(lm, "qwen", undefined).model.compat).toMatchObject({ supportsUsageInStreaming: true });
    expect(profiledModel({ id: "la", type: "llama.app", url: "http://127.0.0.1:9931/v1" }, "q", undefined).model.compat).toMatchObject({ supportsUsageInStreaming: true });
    // An entry without a type on LM Studio's port is LM Studio.
    expect(profiledModel({ id: "p", url: "http://127.0.0.1:1234/v1" }, "q", undefined).model.compat).toMatchObject({ supportsUsageInStreaming: true });
    // A profile turns it off (a server that refuses `stream_options`); other formats have no such flag.
    expect(profiledModel(lm, "qwen", { compat: { supportsUsageInStreaming: false } }).model.compat).toMatchObject({ supportsUsageInStreaming: false });
    expect(profiledModel(lm, "qwen", { format: "responses" }).model.compat).not.toHaveProperty("supportsUsageInStreaming");
    expect(profiledModel({ id: "o", type: "openai-compatible", url: "http://localhost:8000/v1" }, "x", undefined).model.compat).toMatchObject({ supportsUsageInStreaming: false });
    expect(profileDefaults(router, "x/y").compat.chat?.supportsUsageInStreaming).toBe(true);
    expect(profileDefaults(router, "x/y").compat.responses).toEqual(LOCAL_COMPAT.responses);
    expect(profileDefaults(lm, "qwen").compat.chat?.supportsUsageInStreaming).toBe(true);
    expect(profileDefaults({ id: "o", type: "openai-compatible", url: "http://localhost:8000/v1" }, "x").compat.chat?.supportsUsageInStreaming).toBe(false);
  });

  test("defaults show it by kind", () => {
    expect(profileDefaults(claude, "claude-sonnet-4-5").cacheRetention).toBe("short");
    expect(profileDefaults(router, "x").cacheRetention).toBe("short");
    expect(profileDefaults(lm, "qwen").cacheRetention).toBe("none");
  });

  test("set, clear and refuse", () => {
    expect(applyProfileInput(claude, {}, { cacheRetention: "long" })).toEqual({ cacheRetention: "long" });
    expect(applyProfileInput(claude, { cacheRetention: "long" }, { cacheRetention: null })).toEqual({});
    expect(applyProfileInput(lm, {}, { cacheRetention: "none" })).toEqual({ cacheRetention: "none" });
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return (err as DaemonError).params;
      }
      return null;
    };
    expect(code(() => applyProfileInput(claude, {}, { cacheRetention: "forever" as never }))).toEqual({ field: "cacheRetention" });
    expect(code(() => applyProfileInput(lm, {}, { cacheRetention: "short" }))).toEqual({ field: "cacheRetention", kind: "local" });
  });

  test("config.json keeps it; a wrong value is dropped with a warning", () => {
    const { profiles, warnings } = parseProfiles(
      { profiles: [{ connectionId: "claude", modelId: "a", cacheRetention: "long" }, { connectionId: "claude", modelId: "b", cacheRetention: 5 }] },
      "config.json",
    );
    expect(profiles).toEqual([{ connectionId: "claude", modelId: "a", profile: { cacheRetention: "long" } }]);
    expect(warnings).toEqual(["config.json: profile claude/b: cacheRetention ignored"]);
  });
});

test("the write edit mode drops `edit` from the system prompt", () => {
  const build = systemPromptBuilder();
  expect(build({ cwd: "/p" })).toContain("`edit`");
  const write = build({ cwd: "/p", editMode: "write" });
  expect(write).not.toContain("`edit`");
  expect(write).toContain("`write` its whole new content");
  expect(write).not.toContain("{{");
});

describe("ProfileRegistry", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-profiles-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function load(config: unknown) {
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify(config));
    const { registry: connections } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://127.0.0.1:9931/v1" });
    const { registry, warnings } = await ProfileRegistry.load({ path, connections });
    return { path, connections, profiles: registry, warnings };
  }

  test("set and reset write only `profiles`, and keep the rest of the file", async () => {
    const { path, profiles } = await load({ connections: [{ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1" }], permissions: { x: 1 } });
    const seen: number[] = [];
    profiles.subscribe((list) => seen.push(list.length));
    expect(await profiles.set("lm", "qwen", { temperature: 0.4, editMode: "write" })).toEqual({ temperature: 0.4, editMode: "write" });
    let body = JSON.parse(await readFile(path, "utf8"));
    expect(body.profiles).toEqual([{ connectionId: "lm", modelId: "qwen", temperature: 0.4, editMode: "write" }]);
    expect(body.permissions).toEqual({ x: 1 });
    expect(body.connections).toHaveLength(1);
    // Clearing every field drops the entry.
    await profiles.set("lm", "qwen", { temperature: null, editMode: null });
    expect(profiles.get("lm", "qwen")).toBeUndefined();
    await profiles.set("lm", "qwen", { maxTokens: 100 });
    await profiles.reset("lm", "qwen");
    body = JSON.parse(await readFile(path, "utf8"));
    expect(body.profiles).toBeUndefined();
    expect(seen).toEqual([1, 0, 1, 0]);
    // Nothing to reset: nothing written, nobody told.
    await profiles.reset("lm", "qwen");
    expect(seen).toHaveLength(4);
    await expect(profiles.set("ghost", "m", {})).rejects.toMatchObject({ code: "unknown_connection" });
    await expect(profiles.set("lm", "", {})).rejects.toMatchObject({ code: "profile_invalid", params: { field: "modelId" } });
  });

  test("removing a connection removes its profiles, in memory and in the file", async () => {
    const { path, connections, profiles } = await load({
      connections: [
        { id: "local", type: "llama.app" },
        { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1" },
      ],
      profiles: [
        { connectionId: "lm", modelId: "a", temperature: 0.1 },
        { connectionId: "lm", modelId: "b", maxTokens: 10 },
        { connectionId: "local", modelId: "c", reasoning: true },
      ],
    });
    expect(profiles.all()).toHaveLength(3);
    const changed = new Promise<unknown>((resolve) => profiles.subscribe(resolve));
    await connections.remove("lm", () => 0);
    expect(await changed).toEqual([{ connectionId: "local", modelId: "c", profile: { reasoning: true } }]);
    expect(JSON.parse(await readFile(path, "utf8")).profiles).toEqual([{ connectionId: "local", modelId: "c", reasoning: true }]);
    // A new connection of the same id starts without them.
    await connections.add("lm", { type: "lmstudio", url: "http://127.0.0.1:1234/v1" });
    expect(profiles.get("lm", "a")).toBeUndefined();
  });

  test("removing the last connection `local` drops its profiles though an implicit `local` comes back", async () => {
    const { path, connections, profiles } = await load({
      connections: [{ id: "local", type: "lmstudio", url: "http://127.0.0.1:1234/v1" }],
      profiles: [{ connectionId: "local", modelId: "a", temperature: 0.1 }],
    });
    const changed = new Promise<unknown>((resolve) => profiles.subscribe(resolve));
    await connections.remove("local", () => 0);
    // Gone from the file in the removal's own write.
    expect(JSON.parse(await readFile(path, "utf8")).profiles).toBeUndefined();
    expect(connections.has("local")).toBe(true);
    expect(await changed).toEqual([]);
  });

  test("profiles of a connection the file does not list are ignored at start", async () => {
    const { profiles, warnings } = await load({
      connections: [{ id: "local", type: "llama.app" }],
      profiles: [{ connectionId: "gone", modelId: "a", temperature: 0.1 }],
    });
    expect(profiles.all()).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

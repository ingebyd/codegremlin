// Model profiles (SPEC 4.3): the user's settings of one model on one connection, kept in `config.json`
// under `profiles`, and how they shape the pi model and the run of a session.
import { readFile } from "node:fs/promises";
import type { Model } from "@mariozechner/pi-ai";
import { updateConfig } from "./config-file.ts";
import type { ConnectionRegistry } from "./connection-registry.ts";
import { formatOf, formatsOf, kindOf, typeOf, urlOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { DEFAULT_CONTEXT_WINDOW, connectionModel } from "./models.ts";
import type {
  CacheRetention,
  ChatCompat,
  ConversationFormat,
  EditMode,
  MessagesCompat,
  ModelProfile,
  ModelProfileDefaults,
  ModelProfileEntry,
  ModelProfileInput,
  ProfileCompat,
  ResponsesCompat,
} from "./protocol.ts";

/** pi's own cap on `maxTokens` when a run sets none (`buildBaseOptions`). */
export const PI_MAX_TOKENS_CAP = 32000;
/** Upper bound of `contextWindow` and `maxTokens`: a typo, not a model. */
const MAX_TOKENS_LIMIT = 100_000_000;
/** Longest model id a profile takes. */
const MAX_MODEL_ID = 512;

/** pi thinking level of a profile with reasoning on. */
export const REASONING_LEVEL = "medium";
/** pi's thinking budget of that level (`adjustMaxTokensForThinking`). */
const REASONING_BUDGET = 8192;

type FlagKind = "boolean" | readonly string[];

/** The compat flags a profile may set, per format, with their kind (SPEC 4.3; pi-ai `*Compat`). */
export const COMPAT_FLAGS: Record<ConversationFormat, Record<string, FlagKind>> = {
  chat: {
    supportsStore: "boolean",
    supportsDeveloperRole: "boolean",
    supportsReasoningEffort: "boolean",
    supportsUsageInStreaming: "boolean",
    supportsStrictMode: "boolean",
    requiresToolResultName: "boolean",
    requiresAssistantAfterToolResult: "boolean",
    requiresThinkingAsText: "boolean",
    requiresReasoningContentOnAssistantMessages: "boolean",
    sendSessionAffinityHeaders: "boolean",
    supportsLongCacheRetention: "boolean",
    sendPromptCacheKey: "boolean",
    maxTokensField: ["max_tokens", "max_completion_tokens"],
    thinkingFormat: ["openai", "openrouter", "deepseek", "zai", "qwen", "qwen-chat-template"],
  },
  responses: { sendSessionIdHeader: "boolean", supportsLongCacheRetention: "boolean" },
  messages: { supportsEagerToolInputStreaming: "boolean", supportsLongCacheRetention: "boolean" },
};

/** Every flag name of any format, with its kind (a flag two formats share has one kind). */
const ALL_FLAGS: Record<string, FlagKind> = Object.assign({}, ...Object.values(COMPAT_FLAGS));

/**
 * Compat defaults of a model the daemon builds itself (local servers, OpenAI-compatible URLs): every flag
 * off, as checked on llama.app (SPEC 4.3); usage in streaming too (a profile turns it on). The thinking
 * format is pi's own default (`openai`).
 */
export const LOCAL_COMPAT: { chat: Required<ChatCompat>; responses: Required<ResponsesCompat>; messages: Required<MessagesCompat> } = {
  chat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    supportsUsageInStreaming: false,
    supportsStrictMode: false,
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages: false,
    sendSessionAffinityHeaders: false,
    supportsLongCacheRetention: false,
    sendPromptCacheKey: false,
    maxTokensField: "max_tokens",
    thinkingFormat: "openai",
  },
  responses: { sendSessionIdHeader: false, supportsLongCacheRetention: false },
  messages: { supportsEagerToolInputStreaming: false, supportsLongCacheRetention: false },
};

/** Local servers known to send usage in a Chat stream (`stream_options.include_usage`), COMPACT-062. */
const USAGE_IN_STREAM_APPS: readonly string[] = ["lmstudio", "llama.app", "omlx"];

/**
 * Compat defaults of a model the daemon builds for `c`: the local ones, but a cloud OpenAI-compatible URL
 * asks for usage in streaming (Chat), so its token counts and prompt cache reach the session (CONN-044).
 * So do LM Studio, llama.app (COMPACT-062) and oMLX (CONN-169): without the server's counts the context fill is only an
 * estimate, and the compaction threshold could miss a context past the window (LM Studio then cuts it
 * silently). A profile turns it off for a server that refuses `stream_options`.
 */
function builtCompat(c: ConnectionConfig, format: ConversationFormat): Record<string, unknown> {
  const compat: Record<string, unknown> = { ...LOCAL_COMPAT[format] };
  if (format === "chat" && (kindOf(c) === "cloud" || USAGE_IN_STREAM_APPS.includes(typeOf(c)))) compat.supportsUsageInStreaming = true;
  if (format === "chat" && kindOf(c) === "cloud" && knowsPromptCacheKey(c)) compat.sendPromptCacheKey = true;
  return compat;
}

/** pi's defaults of the cloud formats when a catalog model sets no compat of its own. */
const CLOUD_COMPAT: { responses: Required<ResponsesCompat>; messages: Required<MessagesCompat> } = {
  responses: { sendSessionIdHeader: true, supportsLongCacheRetention: true },
  messages: { supportsEagerToolInputStreaming: true, supportsLongCacheRetention: true },
};

/**
 * Prompt cache retention of a cloud model whose profile sets none (CONN-044). `short` (Anthropic 5 minutes;
 * OpenAI gets the key without `prompt_cache_retention`, so the provider's own default applies): an agent's turn sends its next request within seconds (tool calls) and a reply comes
 * within minutes, so the short cache already covers most of a session, and its writes cost less (Anthropic:
 * 1.25 times the input price, 2 times for 1 hour). `long` pays off only for pauses between turns longer than
 * five minutes, so it is the user's choice in the profile.
 */
export const DEFAULT_CLOUD_CACHE_RETENTION: CacheRetention = "short";

const CACHE_RETENTIONS: readonly CacheRetention[] = ["none", "short", "long"];

/** The cache retention a profile shows: a local connection never gets a cloud cache. */
export function cacheRetentionOf(c: ConnectionConfig, profile: ModelProfile | undefined): CacheRetention {
  if (kindOf(c) === "local") return "none";
  return profile?.cacheRetention ?? DEFAULT_CLOUD_CACHE_RETENTION;
}

/**
 * The pi-ai `cacheRetention` of a run. Cloud: the profile's. Local: no cloud cache parameters, that is no
 * Anthropic `cache_control` (Messages) and no `prompt_cache_retention`, but the session's routing key stays
 * as it was before CONN-044: LM Studio keeps its own prompt cache by `prompt_cache_key` (Responses), and a
 * Chat profile that turns on `sendSessionAffinityHeaders` sends them. With `short` and the local compat
 * flags (`supportsLongCacheRetention: false`) pi sends exactly that.
 */
function runCacheRetention(c: ConnectionConfig, profile: ModelProfile | undefined, format: ConversationFormat): CacheRetention {
  if (kindOf(c) === "local") return format === "messages" ? "none" : "short";
  return cacheRetentionOf(c, profile);
}

/**
 * Claude through OpenRouter's Chat API needs Anthropic's `cache_control` markers to cache. pi adds them
 * for its own `openrouter` provider only; a daemon connection has its own provider id.
 */
function isOpenRouterClaude(c: ConnectionConfig, modelId: string): boolean {
  return isOpenRouter(c) && modelId.startsWith("anthropic/");
}

function hostOf(c: ConnectionConfig): string | undefined {
  try {
    return new URL(urlOf(c)).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isOpenRouter(c: ConnectionConfig): boolean {
  const host = hostOf(c);
  return host === "openrouter.ai" || (host?.endsWith(".openrouter.ai") ?? false);
}

/**
 * Chat providers known to take the OpenAI `prompt_cache_key` (POLISH-072): OpenAI itself and OpenRouter.
 * Others may refuse an unknown field (Groq does), so they get it only by a profile flag.
 */
function knowsPromptCacheKey(c: ConnectionConfig): boolean {
  return hostOf(c) === "api.openai.com" || isOpenRouter(c);
}

/** What a run takes from the profile beyond the model (`SessionManagerOptions.prepareRun`). */
export interface RunSettings {
  /** Absent: not sent. */
  temperature?: number;
  /** `repeat_penalty` of a local Chat connection (POLISH-088). Absent: not sent. */
  repeatPenalty?: number;
  /** Absent: pi's default for the model. */
  maxTokens?: number;
  reasoning: boolean;
  editMode: EditMode;
  /** pi-ai `cacheRetention` of every request of the run (`none` on local connections). */
  cacheRetention: CacheRetention;
}

function isCatalog(c: ConnectionConfig): boolean {
  const type = typeOf(c);
  return type === "anthropic" || type === "openai";
}

/** The format a profile asks for, when the connection's type allows it; else the connection's. */
function formatFor(c: ConnectionConfig, profile: ModelProfile | undefined): ConversationFormat {
  const own = profile?.format;
  return own && formatsOf(typeOf(c)).includes(own) ? own : formatOf(c);
}

/** The profile's compat flags that the format has. */
function compatFor(format: ConversationFormat, compat: ProfileCompat | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!compat) return out;
  for (const [flag, value] of Object.entries(compat)) if (flag in COMPAT_FLAGS[format] && value !== undefined) out[flag] = value;
  return out;
}

/**
 * The pi model of `modelId` on `c` with its profile applied, and the run settings. `contextWindow`:
 * what the server reported (absent: the catalog's, else 32768). Throws like `connectionModel`.
 */
export function profiledModel(
  c: ConnectionConfig,
  modelId: string,
  profile: ModelProfile | undefined,
  contextWindow?: number,
): { model: Model<any>; run: RunSettings } {
  const format = formatFor(c, profile);
  const base = connectionModel({ ...c, format }, modelId, profile?.contextWindow ?? contextWindow ?? DEFAULT_CONTEXT_WINDOW);
  const model: Model<any> = { ...base };
  const catalog = isCatalog(c);
  if (profile?.contextWindow !== undefined) model.contextWindow = profile.contextWindow;
  // The reply length goes to the run (`RunSettings.maxTokens`). `model.maxTokens` is the model's ceiling,
  // which pi also uses to fit a thinking budget next to the reply: a catalog model keeps its own, a model
  // the daemon builds grows to the profile's length and never shrinks below its default.
  // With thinking on, the ceiling also holds pi's thinking budget, so the reply keeps its length.
  if (!catalog) {
    const reply = profile?.maxTokens ?? base.maxTokens;
    model.maxTokens = Math.max(base.maxTokens, reply + (profile?.reasoning === true ? REASONING_BUDGET : 0));
  }
  const own = compatFor(format, profile?.compat);
  // A model the daemon builds gets every flag explicitly (`LOCAL_COMPAT`, what `profileDefaults` shows);
  // a catalog model its own, with the profile's on top.
  if (!catalog) model.compat = { ...builtCompat(c, format), ...own };
  else if (Object.keys(own).length > 0) model.compat = { ...(base.compat ?? {}), ...own };
  if (!catalog && format === "chat" && kindOf(c) === "cloud" && isOpenRouterClaude(c, modelId)) {
    model.compat = { ...model.compat, cacheControlFormat: "anthropic" };
  }
  // pi's Chat sends `prompt_cache_key` by the URL (`api.openai.com`); the daemon always says it explicitly
  // (POLISH-072): a local connection never sends it, whatever its URL or a profile saved while it was cloud.
  if (format === "chat" && kindOf(c) === "local") model.compat = { ...model.compat, sendPromptCacheKey: false };
  if (!catalog) {
    // A catalog model says itself whether it can reason. On a model the daemon builds, pi sends reasoning
    // on or off only for a reasoning model: a profile that sets reasoning either way makes it one, and so
    // does a Chat thinking format that switches thinking (Qwen, DeepSeek...), so "off" reaches a server
    // that thinks by default. Without either, nothing is sent (as before profiles).
    const thinking = (model.compat as ChatCompat).thinkingFormat;
    model.reasoning = profile?.reasoning !== undefined || (format === "chat" && thinking !== undefined && thinking !== "openai");
  }
  const run: RunSettings = {
    reasoning: profile?.reasoning === true,
    editMode: profile?.editMode ?? "edit",
    cacheRetention: runCacheRetention(c, profile, format),
  };
  // A cloud Chat profile that asks for long retention its server supports gets the key with it, as pi sends
  // it then on any URL (before POLISH-072), unless the profile turns the key off itself.
  const chat = model.compat as ChatCompat | undefined;
  if (format === "chat" && kindOf(c) === "cloud" && own.sendPromptCacheKey === undefined && run.cacheRetention === "long" && chat?.supportsLongCacheRetention === true) {
    model.compat = { ...model.compat, sendPromptCacheKey: true };
  }
  if (profile?.temperature !== undefined) run.temperature = profile.temperature;
  // Only local Chat servers know `repeat_penalty` (POLISH-088): a cloud one may refuse an unknown field.
  if (profile?.repeatPenalty !== undefined && format === "chat" && kindOf(c) === "local") run.repeatPenalty = profile.repeatPenalty;
  if (profile?.maxTokens !== undefined) run.maxTokens = profile.maxTokens;
  return { model, run };
}

/** What `modelId` on `c` uses where its profile sets nothing (`contextWindow`: as in `profiledModel`). */
export function profileDefaults(c: ConnectionConfig, modelId: string, contextWindow?: number): ModelProfileDefaults {
  const type = typeOf(c);
  const formats = formatsOf(type);
  const base = connectionModel(c, modelId, contextWindow ?? DEFAULT_CONTEXT_WINDOW);
  const compat: ModelProfileDefaults["compat"] = {};
  if (isCatalog(c)) {
    const own = (base.compat ?? {}) as Record<string, unknown>;
    if (type === "anthropic") compat.messages = { ...CLOUD_COMPAT.messages, ...(compatFor("messages", own) as MessagesCompat) };
    else compat.responses = { ...CLOUD_COMPAT.responses, ...(compatFor("responses", own) as ResponsesCompat) };
  } else {
    for (const f of formats) (compat as Record<string, unknown>)[f] = builtCompat(c, f);
  }
  return {
    contextWindow: base.contextWindow,
    maxTokens: base.maxTokens > 0 ? Math.min(base.maxTokens, PI_MAX_TOKENS_CAP) : PI_MAX_TOKENS_CAP,
    ...(isCatalog(c) && base.maxTokens > 0 ? { maxTokensLimit: base.maxTokens } : {}),
    temperature: null,
    repeatPenalty: null,
    compat,
    reasoning: false,
    editMode: "edit",
    format: formatOf(c),
    formats,
    cacheRetention: cacheRetentionOf(c, undefined),
  };
}

function invalid(field: string, params: Record<string, string> = {}): DaemonError {
  return new DaemonError("profile_invalid", { field, ...params });
}

export function checkModelId(modelId: unknown): string {
  if (typeof modelId !== "string" || !modelId.trim() || modelId.length > MAX_MODEL_ID) throw invalid("modelId");
  return modelId;
}

function wholeCount(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_TOKENS_LIMIT;
}

/** A repeat penalty a profile takes: 1 (none) to 2. */
function repeatPenaltyOk(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 2;
}

function flagValueOk(kind: FlagKind, value: unknown): boolean {
  return kind === "boolean" ? typeof value === "boolean" : typeof value === "string" && kind.includes(value);
}

/**
 * Applies `changes` from a client to a profile of a model on `c` and checks the result. Throws
 * `profile_invalid` with the field. The result may be empty (`{}`): no profile.
 */
export function applyProfileInput(c: ConnectionConfig, base: ModelProfile, changes: ModelProfileInput): ModelProfile {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("invalid_message");
  const next: ModelProfile = { ...base, ...(base.compat ? { compat: { ...base.compat } } : {}) };
  const counts = ["contextWindow", "maxTokens"] as const;
  for (const field of counts) {
    const v = changes[field];
    if (v === undefined) continue;
    if (v === null) delete next[field];
    else if (wholeCount(v)) next[field] = v;
    else throw invalid(field);
  }
  if (changes.temperature !== undefined) {
    const t = changes.temperature;
    if (t === null) delete next.temperature;
    else if (typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 2) next.temperature = t;
    else throw invalid("temperature");
  }
  if (changes.repeatPenalty !== undefined) {
    const r = changes.repeatPenalty;
    if (r === null) delete next.repeatPenalty;
    else if (repeatPenaltyOk(r)) next.repeatPenalty = r;
    else throw invalid("repeatPenalty");
  }
  if (changes.reasoning !== undefined) {
    if (changes.reasoning === null) delete next.reasoning;
    else if (typeof changes.reasoning === "boolean") next.reasoning = changes.reasoning;
    else throw invalid("reasoning");
  }
  if (changes.editMode !== undefined) {
    if (changes.editMode === null) delete next.editMode;
    else if (changes.editMode === "edit" || changes.editMode === "write") next.editMode = changes.editMode;
    else throw invalid("editMode");
  }
  if (changes.format !== undefined) {
    const type = typeOf(c);
    if (changes.format === null) delete next.format;
    else if (!(["chat", "responses", "messages"] as unknown[]).includes(changes.format)) throw invalid("format");
    else if (!formatsOf(type).includes(changes.format)) throw invalid("format", { type });
    else next.format = changes.format;
  }
  if (changes.cacheRetention !== undefined) {
    const r = changes.cacheRetention;
    if (r === null) delete next.cacheRetention;
    else if (!(CACHE_RETENTIONS as unknown[]).includes(r)) throw invalid("cacheRetention");
    else if (r !== "none" && kindOf(c) === "local") throw invalid("cacheRetention", { kind: "local" });
    else next.cacheRetention = r;
  }
  if (changes.compat !== undefined) {
    if (changes.compat === null) delete next.compat;
    else if (typeof changes.compat !== "object" || Array.isArray(changes.compat)) throw invalid("compat");
    else {
      const compat: Record<string, unknown> = { ...(next.compat ?? {}) };
      for (const [flag, value] of Object.entries(changes.compat)) {
        const kind = Object.hasOwn(ALL_FLAGS, flag) ? ALL_FLAGS[flag] : undefined;
        if (!kind) throw invalid(`compat.${flag}`);
        if (flag === "sendPromptCacheKey" && value === true && kindOf(c) === "local") throw invalid(`compat.${flag}`, { kind: "local" });
        if (value === null || value === undefined) delete compat[flag];
        else if (flagValueOk(kind, value)) compat[flag] = value;
        else throw invalid(`compat.${flag}`);
      }
      if (Object.keys(compat).length > 0) next.compat = compat as ProfileCompat;
      else delete next.compat;
    }
  }
  // Chat in pi's `openai` thinking format says "reason" only through `reasoning_effort`.
  if (!isCatalog(c) && formatFor(c, next) === "chat" && next.reasoning === true) {
    const compat = { ...LOCAL_COMPAT.chat, ...(next.compat ?? {}) };
    if (compat.thinkingFormat === "openai" && !compat.supportsReasoningEffort) {
      throw invalid(changes.reasoning !== undefined ? "reasoning" : "compat", { conflict: "compat.supportsReasoningEffort" });
    }
  }
  // Messages with thinking on drops the temperature (pi, as Anthropic requires): a setting that would never apply.
  if (formatFor(c, next) === "messages" && next.reasoning === true && next.temperature !== undefined) {
    throw invalid(changes.temperature !== undefined ? "temperature" : "reasoning", { conflict: changes.temperature !== undefined ? "reasoning" : "temperature" });
  }
  return next;
}

function isEmpty(p: ModelProfile): boolean {
  return Object.keys(p).length === 0;
}

/** Field order in `config.json`. */
function serializeEntry(e: ModelProfileEntry): Record<string, unknown> {
  const p = e.profile;
  const out: Record<string, unknown> = { connectionId: e.connectionId, modelId: e.modelId };
  for (const field of ["contextWindow", "maxTokens", "temperature", "repeatPenalty", "reasoning", "editMode", "format", "cacheRetention", "compat"] as const) {
    if (p[field] !== undefined) out[field] = p[field];
  }
  return out;
}

/**
 * Reads the profiles from a parsed `config.json` body. A broken entry is skipped, a broken field dropped,
 * each with a warning: the daemon must start. Fields are checked by kind only; whether a format fits the
 * connection is decided when the profile is used.
 */
export function parseProfiles(body: unknown, path: string): { profiles: ModelProfileEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  const list = body && typeof body === "object" ? (body as { profiles?: unknown }).profiles : undefined;
  if (list === undefined) return { profiles: [], warnings };
  if (!Array.isArray(list)) return { profiles: [], warnings: [`${path}: "profiles" is not a list`] };
  const profiles: ModelProfileEntry[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of list.entries()) {
    const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const connectionId = typeof e.connectionId === "string" ? e.connectionId : "";
    const modelId = typeof e.modelId === "string" ? e.modelId : "";
    const key = `${connectionId}\u0000${modelId}`;
    if (!connectionId || !modelId.trim() || seen.has(key)) {
      warnings.push(`${path}: profile #${i + 1} has ${connectionId && modelId ? "a repeated key" : "no connectionId or modelId"}, skipped`);
      continue;
    }
    seen.add(key);
    const profile: ModelProfile = {};
    const label = `${path}: profile ${connectionId}/${modelId}`;
    if (e.contextWindow !== undefined) {
      if (wholeCount(e.contextWindow)) profile.contextWindow = e.contextWindow;
      else warnings.push(`${label}: contextWindow ignored`);
    }
    if (e.maxTokens !== undefined) {
      if (wholeCount(e.maxTokens)) profile.maxTokens = e.maxTokens;
      else warnings.push(`${label}: maxTokens ignored`);
    }
    if (e.temperature !== undefined) {
      const t = e.temperature;
      if (typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 2) profile.temperature = t;
      else warnings.push(`${label}: temperature ignored`);
    }
    if (e.repeatPenalty !== undefined) {
      if (repeatPenaltyOk(e.repeatPenalty)) profile.repeatPenalty = e.repeatPenalty;
      else warnings.push(`${label}: repeatPenalty ignored`);
    }
    if (e.reasoning !== undefined) {
      if (typeof e.reasoning === "boolean") profile.reasoning = e.reasoning;
      else warnings.push(`${label}: reasoning ignored`);
    }
    if (e.editMode !== undefined) {
      if (e.editMode === "edit" || e.editMode === "write") profile.editMode = e.editMode;
      else warnings.push(`${label}: editMode ignored`);
    }
    if (e.format !== undefined) {
      if (e.format === "chat" || e.format === "responses" || e.format === "messages") profile.format = e.format;
      else warnings.push(`${label}: format ignored`);
    }
    if (e.cacheRetention !== undefined) {
      if ((CACHE_RETENTIONS as unknown[]).includes(e.cacheRetention)) profile.cacheRetention = e.cacheRetention as CacheRetention;
      else warnings.push(`${label}: cacheRetention ignored`);
    }
    if (e.compat !== undefined) {
      if (e.compat && typeof e.compat === "object" && !Array.isArray(e.compat)) {
        const compat: Record<string, unknown> = {};
        for (const [flag, value] of Object.entries(e.compat)) {
          const kind = Object.hasOwn(ALL_FLAGS, flag) ? ALL_FLAGS[flag] : undefined;
          if (kind && flagValueOk(kind, value)) compat[flag] = value;
          else warnings.push(`${label}: compat.${flag} ignored`);
        }
        if (Object.keys(compat).length > 0) profile.compat = compat as ProfileCompat;
      } else warnings.push(`${label}: compat ignored`);
    }
    if (!isEmpty(profile)) profiles.push({ connectionId, modelId, profile });
  }
  return { profiles, warnings };
}

export interface ProfileRegistryOptions {
  /** `<GREMLIN_HOME>/config.json`. Absent: changes are kept in memory only. */
  path?: string;
  /** The connections: a profile belongs to one, and goes when it goes. */
  connections: ConnectionRegistry;
}

/**
 * Model profiles of the daemon (SPEC 4.3). Changes are written to `config.json` (key `profiles`) before
 * they take effect. A removed connection takes its profiles along; profiles of connections the file does
 * not list are ignored at start and dropped with the next write.
 */
export class ProfileRegistry {
  private list: ModelProfileEntry[] = [];
  private readonly listeners = new Set<(profiles: ModelProfileEntry[]) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly unsubscribe: () => void;

  private constructor(private readonly opts: ProfileRegistryOptions) {
    // A removed connection's profiles go with it (and from the file, so a new connection of the same id
    // does not inherit them).
    this.unsubscribe = opts.connections.subscribe((change) => {
      const ids = new Set(change.connections.map((c) => c.id));
      // The removed one even when its id is listed again (the implicit `local` is another connection).
      if (change.removed !== undefined) ids.delete(change.removed);
      const keep = (e: ModelProfileEntry) => ids.has(e.connectionId);
      if (this.list.every(keep)) return;
      void this.serial(() => this.write(this.list.filter(keep))).catch((err) =>
        console.warn("cannot drop the profiles of a removed connection:", err),
      );
    });
  }

  static async load(opts: ProfileRegistryOptions): Promise<{ registry: ProfileRegistry; warnings: string[] }> {
    const registry = new ProfileRegistry(opts);
    const warnings: string[] = [];
    if (opts.path === undefined) return { registry, warnings };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(opts.path, "utf8"));
    } catch (err) {
      // `ConnectionRegistry.load` already warned about a broken file.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !(err instanceof SyntaxError)) {
        warnings.push(`cannot read ${opts.path}: ${(err as Error).message}`);
      }
    }
    const parsed = parseProfiles(body, opts.path);
    warnings.push(...parsed.warnings);
    const ids = new Set(opts.connections.all().map((c) => c.id));
    registry.list = parsed.profiles.filter((e) => ids.has(e.connectionId));
    return { registry, warnings };
  }

  static inMemory(connections: ConnectionRegistry): ProfileRegistry {
    return new ProfileRegistry({ connections });
  }

  /** Stops following the connections. */
  close(): void {
    this.unsubscribe();
  }

  get(connectionId: string, modelId: string): ModelProfile | undefined {
    const e = this.list.find((x) => x.connectionId === connectionId && x.modelId === modelId);
    return e ? structuredClone(e.profile) : undefined;
  }

  all(): ModelProfileEntry[] {
    return structuredClone(this.list);
  }

  subscribe(listener: (profiles: ModelProfileEntry[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Changes a model's profile. `check` runs on the result before it is written (the server builds the
   * defaults there, so a cloud model pi-ai does not know is refused). Resolves with the new profile.
   */
  set(connectionId: string, modelId: string, changes: ModelProfileInput, check?: (p: ModelProfile) => void): Promise<ModelProfile> {
    return this.serial(async () => {
      const c = this.opts.connections.get(connectionId);
      if (!c || !this.opts.connections.has(connectionId)) throw new DaemonError("unknown_connection", { id: connectionId });
      checkModelId(modelId);
      const next = applyProfileInput(c, this.get(connectionId, modelId) ?? {}, changes);
      check?.(next);
      const rest = this.list.filter((x) => !(x.connectionId === connectionId && x.modelId === modelId));
      await this.write(isEmpty(next) ? rest : [...rest, { connectionId, modelId, profile: next }]);
      return structuredClone(next);
    });
  }

  /** Drops a model's profile (nothing to drop: nothing written). */
  reset(connectionId: string, modelId: string): Promise<void> {
    return this.serial(async () => {
      if (!this.opts.connections.has(connectionId)) throw new DaemonError("unknown_connection", { id: connectionId });
      checkModelId(modelId);
      const rest = this.list.filter((x) => !(x.connectionId === connectionId && x.modelId === modelId));
      if (rest.length !== this.list.length) await this.write(rest);
    });
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.catch(() => {}).then(op);
    this.tail = run;
    return run;
  }

  private async write(list: ModelProfileEntry[]): Promise<void> {
    if (this.opts.path !== undefined) {
      await updateConfig(this.opts.path, (body) => {
        if (list.length > 0) body.profiles = list.map(serializeEntry);
        else delete body.profiles;
      });
    }
    this.list = list;
    const snapshot = this.all();
    for (const l of this.listeners) {
      try {
        l(snapshot);
      } catch (err) {
        console.error("profiles listener failed:", err);
      }
    }
  }
}

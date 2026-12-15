// How sessions get their model, key and server state from their connection (SPEC 4.1): shared by the
// daemon's entry point and the tests, so both run the same wiring.
import type { Model } from "@mariozechner/pi-ai";
import type { ConnectionRegistry } from "./connection-registry.ts";
import { isOnThisMac, kindOf, typeOf, type ConnectionConfig } from "./connections.ts";
import type { RunConstraints } from "./sessions.ts";
import { DaemonError } from "./errors.ts";
import { DEFAULT_CONTEXT_WINDOW, LLM_URL, localModel, type ModelsProbe } from "./models.ts";
import { scanModels } from "./model-scan.ts";
import { profileDefaults, profiledModel, type ProfileRegistry, type RunSettings } from "./profiles.ts";
import type { ModelProfileDefaults } from "./protocol.ts";

export interface SessionModelHooks {
  /** `SessionManagerOptions.modelFactory`: never throws (an unknown connection gets a placeholder). */
  modelFactory: (modelId: string, connectionId: string) => Model<any>;
  /** `SessionManagerOptions.prepareRun`: the connection's model, key and the model's profile as they are now. */
  prepareRun: (connectionId: string, modelId: string, opts?: RunConstraints) => Promise<{ model: Model<any>; apiKey?: string; run: RunSettings }>;
  /** What a model uses where its profile sets nothing (with the context size its server reported). */
  profileDefaults: (connectionId: string, modelId: string) => ModelProfileDefaults;
  /**
   * `DaemonServerOptions.probeConnection`: a server's models scanned by its type (`scanModels`), with its
   * key (LM Studio's `LM_API_TOKEN`). The context sizes found go to the sessions' models and to
   * `profileDefaults`.
   */
  probeConnection: (c: ConnectionConfig) => Promise<ModelsProbe>;
}

export function sessionModelHooks(
  registry: ConnectionRegistry,
  opts: {
    probe?: (c: ConnectionConfig, apiKey: string | undefined) => Promise<ModelsProbe>;
    fallbackUrl?: string;
    /** Model profiles (SPEC 4.3). Absent: every model runs on its defaults. */
    profiles?: ProfileRegistry;
  } = {},
): SessionModelHooks {
  /** Context sizes the servers reported, per connection and model, so sessions get the right window. */
  const windows = new Map<string, number>();
  /**
   * Models their server says take images (BRW-157): a model the daemon builds is text-only otherwise, so a local
   * vision model gets pictures (a browser screenshot, an MCP tool's image) only once its server said so.
   */
  const visions = new Map<string, string>();
  /** The server a scan saw: a vision entry holds only while the connection still points there. */
  const target = (c: ConnectionConfig) => `${typeOf(c)}\u0000${c.url ?? ""}`;
  const key = (connectionId: string, modelId: string) => `${connectionId}\u0000${modelId}`;
  const seeing = (model: Model<any>, connectionId: string, modelId: string): Model<any> => {
    const c = registry.get(connectionId);
    const seen = c !== undefined && visions.get(key(connectionId, modelId)) === target(c);
    return seen && !model.input.includes("image") ? { ...model, input: [...model.input, "image"] } : model;
  };
  const probe = opts.probe ?? ((c, apiKey) => scanModels(c, apiKey));

  function modelOf(connectionId: string, modelId: string): Model<any> {
    const c = registry.get(connectionId);
    if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
    return seeing(profiledModel(c, modelId, opts.profiles?.get(connectionId, modelId), windows.get(key(connectionId, modelId))).model, connectionId, modelId);
  }

  return {
    modelFactory: (modelId, connectionId) => {
      try {
        return modelOf(connectionId, modelId);
      } catch {
        // The run says why (`prepareRun`); the transcript still opens.
        return localModel(modelId, DEFAULT_CONTEXT_WINDOW, opts.fallbackUrl ?? LLM_URL);
      }
    },
    prepareRun: async (connectionId, modelId, constraints) => {
      // URL and key from one snapshot of the settings: a key change in between never mixes the two.
      const c = registry.get(connectionId);
      if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
      // A session held to this Mac (REL-240, CONN-252): judged on the same snapshot the request is built from, so a connection edited to a
      // cloud one or to another computer meanwhile is caught.
      if (constraints?.localOnly && !isOnThisMac(c)) throw new DaemonError("cloud_needs_connection", { id: connectionId });
      if (constraints?.ownServersOnly && kindOf(c) !== "local") throw new DaemonError("cloud_needs_connection", { id: connectionId });
      const { model, run } = profiledModel(c, modelId, opts.profiles?.get(connectionId, modelId), windows.get(key(connectionId, modelId)));
      const apiKey = await registry.keyOf(c);
      const type = typeOf(c);
      if (!apiKey && (type === "anthropic" || type === "openai")) throw new DaemonError("api_key_required", { id: connectionId });
      return { model: seeing(model, connectionId, modelId), apiKey, run };
    },
    profileDefaults: (connectionId, modelId) => {
      const c = registry.get(connectionId);
      if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
      return profileDefaults(c, modelId, windows.get(key(connectionId, modelId)));
    },
    probeConnection: async (c) => {
      const apiKey = await registry.keyOf(c).catch(() => undefined);
      const state = await probe(c, apiKey);
      // A scan of settings that changed meanwhile (another URL or type) says nothing about the server now.
      const now = registry.get(c.id);
      if (now && now.url === c.url && typeOf(now) === typeOf(c)) {
        // What this scan says replaces what an earlier one said: only a model it confirms sees images.
        if (state.online) for (const k of [...visions.keys()]) if (k.startsWith(`${c.id}\u0000`)) visions.delete(k);
        for (const m of state.models) {
          windows.set(key(c.id, m.id), m.contextWindow);
          if (m.capabilities?.vision === true) visions.set(key(c.id, m.id), target(now));
        }
      }
      return state;
    },
  };
}

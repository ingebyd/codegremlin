// How sessions get their model, key and server state from their connection (SPEC 4.1): shared by the
// daemon's entry point and the tests, so both run the same wiring.
import type { Model } from "@mariozechner/pi-ai";
import type { ConnectionRegistry } from "./connection-registry.ts";
import { typeOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { DEFAULT_CONTEXT_WINDOW, LLM_URL, localModel, type ModelsProbe } from "./models.ts";
import { scanModels } from "./model-scan.ts";
import { profileDefaults, profiledModel, type ProfileRegistry, type RunSettings } from "./profiles.ts";
import type { ModelProfileDefaults } from "./protocol.ts";

export interface SessionModelHooks {
  /** `SessionManagerOptions.modelFactory`: never throws (an unknown connection gets a placeholder). */
  modelFactory: (modelId: string, connectionId: string) => Model<any>;
  /** `SessionManagerOptions.prepareRun`: the connection's model, key and the model's profile as they are now. */
  prepareRun: (connectionId: string, modelId: string) => Promise<{ model: Model<any>; apiKey?: string; run: RunSettings }>;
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
  const key = (connectionId: string, modelId: string) => `${connectionId}\u0000${modelId}`;
  const probe = opts.probe ?? ((c, apiKey) => scanModels(c, apiKey));

  function modelOf(connectionId: string, modelId: string): Model<any> {
    const c = registry.get(connectionId);
    if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
    return profiledModel(c, modelId, opts.profiles?.get(connectionId, modelId), windows.get(key(connectionId, modelId))).model;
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
    prepareRun: async (connectionId, modelId) => {
      // URL and key from one snapshot of the settings: a key change in between never mixes the two.
      const c = registry.get(connectionId);
      if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
      const { model, run } = profiledModel(c, modelId, opts.profiles?.get(connectionId, modelId), windows.get(key(connectionId, modelId)));
      const apiKey = await registry.keyOf(c);
      const type = typeOf(c);
      if (!apiKey && (type === "anthropic" || type === "openai")) throw new DaemonError("api_key_required", { id: connectionId });
      return { model, apiKey, run };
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
        for (const m of state.models) windows.set(key(c.id, m.id), m.contextWindow);
      }
      return state;
    },
  };
}

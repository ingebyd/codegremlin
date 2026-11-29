// Loading a model when the user picks it (CONN-120): a pick (`models.autoload`, `create`, `setModel`) starts the
// load on a server that can load (LM Studio's native API, llama.app's `POST /models/load`) when the model is not
// in memory; a turn on the model waits for the load to end; the model a session leaves is unloaded when the app
// loaded it and no session uses it any more.
import type { ConnectionRegistry } from "./connection-registry.ts";
import { typeOf, urlOf } from "./connections.ts";
import { DaemonError, toUserError } from "./errors.ts";
import { llamaLoadStart, llamaModelStatus, llamaUnload, loadModel, unloadModel, type LoadOptions } from "./model-scan.ts";
import type { ModelsProbe } from "./models.ts";
import type { ProfileRegistry } from "./profiles.ts";
import type { ModelLoadState, SessionModelRef, UserError } from "./protocol.ts";

export interface AutoloadOptions extends LoadOptions {
  /** How often a llama.app load is looked at while it runs. Default 1 s. */
  pollMs?: number;
}

export interface ModelAutoloaderDeps {
  connections: ConnectionRegistry;
  /** Model profiles: LM Studio loads with the profile's context size. */
  profiles?: ProfileRegistry;
  /** A look at the connection's server that starts after this call (a load or unload just ended). */
  refresh(connectionId: string): Promise<ModelsProbe>;
  /** Tells every client (`modelLoad`). */
  publish(state: ModelLoadState): void;
  /** Some session (chips included) runs on the model now or will at its next turn. */
  inUse(ref: SessionModelRef): boolean;
  options?: AutoloadOptions;
}

interface Load {
  /** `checking`: looking whether a load is needed (not shown); `loading`: shown to clients. */
  status: "checking" | "loading" | "failed";
  error?: UserError;
  /** Settles (never rejects) when the load ends either way. */
  done: Promise<void>;
}

/** A model the app loaded: unloaded again when no session uses it. */
interface Owned {
  /** The server it was loaded on (the connection may move to another). */
  url: string;
  /** LM Studio's instance. */
  instanceId?: string;
}

const keyOf = (r: SessionModelRef) => `${r.connectionId}\u0000${r.modelId}`;

export class ModelAutoloader {
  private readonly loads = new Map<string, Load>();
  private readonly owned = new Map<string, Owned>();
  private readonly unloading = new Map<string, Promise<void>>();
  /** Models a session left while their load still ran: released again when it ends. */
  private readonly releaseAfterLoad = new Set<string>();
  /** llama.app servers (by URL) without `POST /models/load`: they load on the first request. */
  private readonly noLoadRoute = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: ModelAutoloaderDeps) {}

  /** Loads under way or failed, for `init`. */
  states(): ModelLoadState[] {
    const out: ModelLoadState[] = [];
    for (const [k, l] of this.loads) {
      if (l.status === "checking") continue;
      const [connectionId, modelId] = k.split("\u0000") as [string, string];
      out.push({ connectionId, modelId, status: l.status, ...(l.error ? { error: l.error } : {}) });
    }
    return out;
  }

  /** The load a turn on `ref` waits for; null when none is under way (the turn starts in the same tick). */
  wait(ref: SessionModelRef): Promise<void> | null {
    const l = this.loads.get(keyOf(ref));
    return l && l.status !== "failed" ? l.done : null;
  }

  /**
   * The user picked `ref`: starts its load when its server can load and does not have it in memory. Picking a
   * model whose load is under way does nothing; one whose load failed tries again.
   */
  request(ref: SessionModelRef): void {
    if (this.stopped) return;
    const k = keyOf(ref);
    const cur = this.loads.get(k);
    if (cur && cur.status !== "failed") return;
    const c = this.deps.connections.get(ref.connectionId);
    if (!c) return;
    const type = typeOf(c);
    if (type !== "lmstudio" && type !== "llama.app") return;
    if (type === "llama.app" && this.noLoadRoute.has(urlOf(c))) {
      if (cur) this.finish(k, ref);
      return;
    }
    this.releaseAfterLoad.delete(k);
    const load: Load = { status: "checking", done: Promise.resolve() };
    // A failure clients still show goes away even when no load turns out to be needed now.
    const failedBefore = cur !== undefined;
    load.done = this.run(ref, load).then(
      () => {
        if (this.loads.get(k) !== load) return;
        this.finish(k, ref, load.status !== "checking" || failedBefore);
        if (this.releaseAfterLoad.delete(k)) this.release(ref);
      },
      (err: unknown) => {
        if (this.loads.get(k) !== load) return;
        this.releaseAfterLoad.delete(k);
        load.status = "failed";
        load.error = toUserError(err);
        if (!this.stopped) this.deps.publish({ ...ref, status: "failed", error: load.error });
      },
    );
    this.loads.set(k, load);
  }

  /**
   * A session left model `ref` (its change applied): unloaded when the app loaded it, no session uses it and no
   * load of it runs.
   */
  release(ref: SessionModelRef): void {
    if (this.stopped) return;
    const k = keyOf(ref);
    const l = this.loads.get(k);
    // Still loading: looked at again when the load ends (the app may own it then).
    if (l && l.status !== "failed") {
      this.releaseAfterLoad.add(k);
      return;
    }
    const own = this.owned.get(k);
    if (!own) return;
    if (this.deps.inUse(ref)) return;
    this.owned.delete(k);
    const c = this.deps.connections.get(ref.connectionId);
    // Moved to another server meanwhile: the old one is none of the app's business now.
    if (!c || urlOf(c) !== own.url) return;
    const type = typeOf(c);
    const job = (async () => {
      const apiKey = await this.deps.connections.keyOf(c);
      if (type === "lmstudio" && own.instanceId) await unloadModel(c, apiKey, own.instanceId, this.deps.options);
      else if (type === "llama.app") await llamaUnload(c, apiKey, ref.modelId, this.deps.options);
      await this.deps.refresh(ref.connectionId).catch(() => {});
    })()
      .catch((err: unknown) => console.warn(`[autoload] cannot unload ${ref.modelId} from ${ref.connectionId}:`, err instanceof Error ? err.message : err))
      .finally(() => {
        if (this.unloading.get(k) === job) this.unloading.delete(k);
      });
    this.unloading.set(k, job);
  }

  /**
   * The user unloaded `modelId` (or one of its instances) by hand: whatever the server loads under it later is
   * not the app's.
   */
  forget(connectionId: string, modelId?: string, instanceIds: readonly string[] = []): void {
    for (const [k, own] of this.owned) {
      const [conn, model] = k.split("\u0000") as [string, string];
      if (conn !== connectionId) continue;
      if (model === modelId || (own.instanceId !== undefined && instanceIds.includes(own.instanceId))) this.owned.delete(k);
    }
  }

  /** No more loads or unloads start; those under way end on their own. */
  stop(): void {
    this.stopped = true;
  }

  private finish(k: string, ref: SessionModelRef, shown = true): void {
    this.loads.delete(k);
    if (shown && !this.stopped) this.deps.publish({ ...ref, status: "done" });
  }

  private async run(ref: SessionModelRef, load: Load): Promise<void> {
    const k = keyOf(ref);
    // An unload of it still under way: the server's answer after it says whether it is in memory.
    await this.unloading.get(k);
    const c = this.deps.connections.get(ref.connectionId);
    if (!c) return;
    const state = await this.deps.refresh(ref.connectionId);
    // A server that is down: the session waits for it as before (SPEC 4.4).
    if (!(state.reachable ?? state.online)) return;
    // It wants a key it does not have or refuses: the load cannot start, the user should know why.
    if (state.hint?.code === "auth_required") throw new DaemonError("connection_auth_failed", { id: ref.connectionId });
    const model = state.models.find((m) => m.id === ref.modelId);
    // Not listed, or in memory (`loaded` absent: the server does not say).
    if (!model || model.loaded !== false) return;
    const now = this.deps.connections.get(ref.connectionId);
    if (!now || urlOf(now) !== urlOf(c) || typeOf(now) !== typeOf(c)) return;
    const apiKey = await this.deps.connections.keyOf(c);
    const url = urlOf(c);
    if (typeOf(c) === "lmstudio") {
      this.show(ref, load);
      const contextLength = this.deps.profiles?.get(ref.connectionId, ref.modelId)?.contextWindow;
      const { instanceId } = await loadModel(c, apiKey, ref.modelId, contextLength, this.deps.options);
      this.owned.set(k, { url, instanceId });
    } else {
      const started = await llamaLoadStart(c, apiKey, ref.modelId, this.deps.options);
      if (started === "unsupported") {
        this.noLoadRoute.add(url);
        return;
      }
      this.show(ref, load);
      await this.untilLoaded(c, apiKey, ref);
      if (started === "started") this.owned.set(k, { url });
    }
    // The context size of the loaded model (a server may report a wrong one before) reaches sessions before the turn.
    await this.deps.refresh(ref.connectionId).catch(() => {});
  }

  private show(ref: SessionModelRef, load: Load): void {
    load.status = "loading";
    delete load.error;
    if (!this.stopped) this.deps.publish({ ...ref, status: "loading" });
  }

  /** Follows a llama.app load until the server has the model in memory, or says the start failed. */
  private async untilLoaded(c: Parameters<typeof llamaModelStatus>[0], apiKey: string | undefined, ref: SessionModelRef): Promise<void> {
    const timeoutMs = this.deps.options?.timeoutMs ?? 600_000;
    const pollMs = this.deps.options?.pollMs ?? 1000;
    const until = Date.now() + timeoutMs;
    let lastError: unknown;
    for (;;) {
      let st: Awaited<ReturnType<typeof llamaModelStatus>> | undefined;
      try {
        st = await llamaModelStatus(c, apiKey, ref.modelId);
      } catch (err) {
        // A refused key does not get better by waiting.
        if (err instanceof DaemonError && err.code === "connection_auth_failed") throw err;
        // A server busy loading may not answer for a moment.
        lastError = err;
      }
      if (st === null) throw new DaemonError("model_not_found", { connectionId: ref.connectionId, modelId: ref.modelId });
      if (st) {
        if (st.failed !== undefined) throw new DaemonError("model_load_failed", { connectionId: ref.connectionId, modelId: ref.modelId }, `the model's server exited with code ${st.failed}`);
        if (st.state === "loaded") return;
        if (st.state === "unloaded") throw new DaemonError("model_load_failed", { connectionId: ref.connectionId, modelId: ref.modelId }, "the server unloaded the model");
      }
      if (Date.now() >= until || this.stopped) {
        const detail = lastError instanceof Error ? lastError.message : "the load did not end in time";
        throw new DaemonError("model_load_failed", { connectionId: ref.connectionId, modelId: ref.modelId }, detail);
      }
      await Bun.sleep(pollMs);
    }
  }
}

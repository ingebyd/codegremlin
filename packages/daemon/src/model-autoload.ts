// Loading a model when the user picks it (CONN-120): a pick (`models.autoload`, `create`, `setModel`) starts the
// load on a server that can load (LM Studio's native API, llama.app's `POST /models/load`, oMLX's
// `POST /v1/models/{id}/load`, CONN-169) when the model is not
// in memory; a turn on the model waits for the load to end; the model a session leaves is unloaded when the app
// loaded it and no session uses it any more (not on oMLX, CONN-169: its unload aborts other clients' requests).
// A turn's start (CONN-140): the server may have unloaded the model after idle. `beforeTurn` asks it quickly; an
// unloaded model is loaded like a pick (the turn waits), or, on a server that loads only on request, shown as
// loading until the reply's first output.
import type { ConnectionRegistry } from "./connection-registry.ts";
import { typeOf, urlOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError, toUserError } from "./errors.ts";
import { llamaLoadStart, llamaModelStatus, llamaUnload, lmStudioList, loadModel, serverRoot, unloadModel, type LoadOptions } from "./model-scan.ts";
import type { ModelsProbe } from "./models.ts";
import { omlxLoad, omlxLoadProgress, omlxModelState } from "./omlx.ts";
import type { ProfileRegistry } from "./profiles.ts";
import type { ModelLoadState, SessionModelRef, UserError } from "./protocol.ts";

export interface AutoloadOptions extends LoadOptions {
  /** How often a llama.app load is looked at while it runs. Default 1 s. */
  pollMs?: number;
  /** How long a turn's start waits for the server to say whether its model is in memory (CONN-140). Default 1.5 s. */
  checkMs?: number;
}

/** What a turn's start got from `beforeTurn` (CONN-140). */
export interface TurnWake {
  /**
   * The model is shown loading until the reply's first output: call this then, or at the turn's end, whichever
   * comes first (more calls do nothing).
   */
  settle?: () => void;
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
  /** When it was shown loading. */
  since?: number;
  /** llama.app had no load route after all: a turn's start shows it until the reply instead (CONN-140). */
  noRoute?: boolean;
  /** Turn starts waiting for it (CONN-140). */
  waiters: number;
}

/** Turns that run on a model the server loads on their request (CONN-140): shown until their first output. */
interface ReplyWait {
  turns: number;
  since: number;
}

/** A model the app loaded: unloaded again when no session uses it. */
interface Owned {
  /** The server it was loaded on (the connection may move to another). */
  url: string;
  /** LM Studio's instance. */
  instanceId?: string;
}

const keyOf = (r: SessionModelRef) => `${r.connectionId}\u0000${r.modelId}`;

/** Server types whose models the daemon loads on a pick and asks about at a turn's start. */
const canAutoload = (type: string) => type === "lmstudio" || type === "llama.app" || type === "omlx";

/** A server in `noLoadRoute`: its type and URL. */
const routeKey = (c: ConnectionConfig) => `${typeOf(c)}\u0000${urlOf(c)}`;

export class ModelAutoloader {
  private readonly loads = new Map<string, Load>();
  private readonly owned = new Map<string, Owned>();
  private readonly unloading = new Map<string, Promise<void>>();
  /** Models a session left while their load still ran: released again when it ends. */
  private readonly releaseAfterLoad = new Set<string>();
  /** Models a session left while another one still used them (REL-220): released again by `retryReleases`. */
  private readonly releaseWhenFree = new Map<string, SessionModelRef>();
  /** Servers (by type and URL) without a load route (llama.app, an older oMLX): they load on the first request. */
  private readonly noLoadRoute = new Set<string>();
  private readonly replyWaits = new Map<string, ReplyWait>();
  private stopped = false;

  constructor(private readonly deps: ModelAutoloaderDeps) {}

  /** Loads under way or failed, for `init`. */
  states(): ModelLoadState[] {
    const out: ModelLoadState[] = [];
    for (const [k, l] of this.loads) {
      if (l.status === "checking") continue;
      const [connectionId, modelId] = k.split("\u0000") as [string, string];
      out.push({ connectionId, modelId, status: l.status, ...(l.error ? { error: l.error } : {}), ...(l.status === "loading" && l.since !== undefined ? { since: l.since } : {}) });
    }
    for (const [k, w] of this.replyWaits) {
      if (this.loads.get(k)?.status === "loading") continue;
      const [connectionId, modelId] = k.split("\u0000") as [string, string];
      out.push({ connectionId, modelId, status: "loading", since: w.since, untilReply: true });
    }
    return out;
  }

  /** The load a turn on `ref` waits for; null when none is under way (the turn starts in the same tick). */
  wait(ref: SessionModelRef): Promise<void> | null {
    const l = this.loads.get(keyOf(ref));
    return l && l.status !== "failed" ? l.done : null;
  }

  /**
   * A turn on `ref` starts (CONN-140; not its follow-ups): what it waits for before its model is asked. A load
   * under way (a pick) is waited for as in CONN-120. Otherwise the server is asked whether the model is in memory
   * (at most `checkMs`; no answer: the turn goes as usual). Unloaded: loaded like a pick, the turn waits; on a
   * server that loads only on request (llama.app without `POST /models/load`, or one loading it already) the
   * model is shown loading until the reply's first output (`TurnWake.settle`). Null: nothing to wait for (a
   * server type that does not say, or the daemon stopping), the turn starts in the same tick.
   */
  beforeTurn(ref: SessionModelRef, signal?: AbortSignal): Promise<TurnWake> | null {
    if (this.stopped) return null;
    const c = this.deps.connections.get(ref.connectionId);
    if (!c) return null;
    const type = typeOf(c);
    if (!canAutoload(type)) return null;
    const cur = this.loads.get(keyOf(ref));
    if (cur && cur.status !== "failed") return this.waitLoad(ref, cur);
    return this.wake(ref, c, signal).catch(() => ({}));
  }

  private async wake(ref: SessionModelRef, c: ConnectionConfig, signal?: AbortSignal): Promise<TurnWake> {
    const state = await this.quickState(ref, c);
    // The turn was stopped meanwhile: nothing starts for it.
    if (!state || this.stopped || signal?.aborted) return {};
    const k = keyOf(ref);
    if (state === "loaded") {
      // In memory after all (loaded by the turn's request, or by hand): a failure from before goes.
      if (this.loads.get(k)?.status === "failed") this.finish(k, ref);
      return {};
    }
    // A pick started a load meanwhile.
    const cur = this.loads.get(k);
    if (cur && cur.status !== "failed") return this.waitLoad(ref, cur);
    // The connection moved to another server meanwhile: its answer is about the old one.
    const now = this.deps.connections.get(ref.connectionId);
    if (!now || urlOf(now) !== urlOf(c) || typeOf(now) !== typeOf(c)) return {};
    // Another connection to the same server loads the model already: no second copy.
    const twin = this.sameServerLoad(ref, c);
    if (twin) return this.waitTwin(ref, twin);
    if (state === "unloaded" && !this.noLoadRoute.has(routeKey(c))) {
      this.request(ref, true);
      const l = this.loads.get(k);
      return l && l.status !== "failed" ? this.waitLoad(ref, l) : {};
    }
    return this.untilReply(ref);
  }

  /** A turn on `ref` waits for the load of the same model through another connection: shown under its own key. */
  private async waitTwin(ref: SessionModelRef, twin: Load): Promise<TurnWake> {
    const since = twin.since ?? Date.now();
    if (!this.stopped) this.deps.publish({ ...ref, status: "loading", since });
    await twin.done;
    if (this.stopped || this.loads.has(keyOf(ref))) return {};
    if (twin.status === "failed") {
      // Kept like a failed load of its own: listed in `init`, cleared or retried by the next turn or pick.
      const error = twin.error;
      this.loads.set(keyOf(ref), { status: "failed", ...(error ? { error } : {}), done: Promise.resolve(), waiters: 0 });
      this.deps.publish({ ...ref, status: "failed", ...(error ? { error } : {}) });
    } else this.deps.publish({ ...ref, status: "done" });
    return {};
  }

  /** A load of `ref`'s model under way through another connection to the same server. */
  private sameServerLoad(ref: SessionModelRef, c: ConnectionConfig): Load | undefined {
    const root = serverRoot(urlOf(c));
    for (const [k, l] of this.loads) {
      if (l.status === "failed") continue;
      const [connectionId, modelId] = k.split("\u0000") as [string, string];
      if (modelId !== ref.modelId || connectionId === ref.connectionId) continue;
      const other = this.deps.connections.get(connectionId);
      if (other && typeOf(other) === typeOf(c) && serverRoot(urlOf(other)) === root) return l;
    }
    return undefined;
  }

  /** A turn's start waits for `load`; one that found no load route shows the model until the reply. */
  private async waitLoad(ref: SessionModelRef, load: Load): Promise<TurnWake> {
    load.waiters++;
    try {
      await load.done;
    } finally {
      load.waiters--;
    }
    return load.noRoute && !this.stopped ? this.untilReply(ref, load.since) : {};
  }

  /** Shows `ref` loading until the turn's first output (`settle`); turns on the same model share it. */
  private untilReply(ref: SessionModelRef, since?: number): TurnWake {
    const k = keyOf(ref);
    // A failure from before: the server is loading the model now.
    if (this.loads.get(k)?.status === "failed") this.loads.delete(k);
    let w = this.replyWaits.get(k);
    if (!w) {
      w = { turns: 0, since: since ?? Date.now() };
      this.replyWaits.set(k, w);
    }
    w.turns++;
    const wait = w;
    if (this.loads.get(k)?.status !== "loading") this.deps.publish({ ...ref, status: "loading", since: wait.since, untilReply: true });
    let settled = false;
    return {
      settle: () => {
        if (settled) return;
        settled = true;
        if (this.replyWaits.get(k) !== wait || --wait.turns > 0) return;
        this.replyWaits.delete(k);
        // A load a pick started meanwhile and shows reports its own end; one still checking may end unseen.
        if (this.loads.get(k)?.status !== "loading" && !this.stopped) this.deps.publish({ ...ref, status: "done" });
      },
    };
  }

  /**
   * Whether the server has `ref` in memory now: `loaded`, `unloaded`, `loading` (llama.app loads it already), or
   * null (not listed, not known, or no answer within `checkMs`).
   */
  private async quickState(ref: SessionModelRef, c: ConnectionConfig): Promise<"loaded" | "unloaded" | "loading" | null> {
    const ms = this.deps.options?.checkMs ?? 1500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    });
    try {
      return await Promise.race([this.readState(ref, c, ms).catch(() => null), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readState(ref: SessionModelRef, c: ConnectionConfig, ms: number): Promise<"loaded" | "unloaded" | "loading" | null> {
    const apiKey = await this.deps.connections.keyOf(c);
    if (typeOf(c) === "omlx") return omlxModelState(c, apiKey, ref.modelId, ms);
    if (typeOf(c) === "lmstudio") {
      const list = await lmStudioList(urlOf(c), apiKey, ms);
      if (list.kind !== "models") return null;
      // An instance under its own identifier is not in the native list: not known.
      const loaded = list.models.find((m) => m.id === ref.modelId)?.loaded;
      return loaded === false ? "unloaded" : loaded === true ? "loaded" : null;
    }
    const st = await llamaModelStatus(c, apiKey, ref.modelId, ms);
    if (!st) return null;
    // An earlier start that failed leaves its exit code on an unloaded model: a new load may work.
    return st.state === "other" ? null : st.state;
  }

  /**
   * The user picked `ref`: starts its load when its server can load and does not have it in memory. Picking a
   * model whose load is under way does nothing; one whose load failed tries again.
   */
  request(ref: SessionModelRef, shown = false): void {
    if (this.stopped) return;
    const k = keyOf(ref);
    // Picked again by the user (REL-220): an older wish to unload it is gone; leaving it again asks anew. Not a load a
    // turn's start asks for (`wake`, `shown`): the session that left it still wants it gone once nobody uses it.
    if (!shown) this.releaseWhenFree.delete(k);
    const cur = this.loads.get(k);
    if (cur && cur.status !== "failed") return;
    const c = this.deps.connections.get(ref.connectionId);
    if (!c) return;
    const type = typeOf(c);
    if (!canAutoload(type)) return;
    if (this.noLoadRoute.has(routeKey(c))) {
      if (cur) this.finish(k, ref);
      return;
    }
    // Another connection to the same server loads the model already: no second copy.
    if (this.sameServerLoad(ref, c)) return;
    this.releaseAfterLoad.delete(k);
    const load: Load = { status: "checking", done: Promise.resolve(), waiters: 0 };
    // A turn's start found it unloaded (CONN-140): shown at once, not after the server is scanned again.
    if (shown) this.show(ref, load);
    // A failure clients still show goes away even when no load turns out to be needed now.
    const failedBefore = cur !== undefined;
    load.done = this.run(ref, load).then(
      () => {
        if (this.loads.get(k) !== load) return;
        // No load route after all: the turn that asked shows the model until its reply (`beforeTurn`).
        this.finish(k, ref, (load.status !== "checking" || failedBefore) && !(load.noRoute && load.waiters > 0));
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
    if (!own) {
      this.releaseWhenFree.delete(k);
      return;
    }
    if (this.deps.inUse(ref)) {
      this.releaseWhenFree.set(k, ref);
      return;
    }
    this.releaseWhenFree.delete(k);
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
   * A subagent on model `ref` ended (REL-220): `ref` is unloaded now if a session left it while the subagent still used
   * it and nobody uses it any more. A subagent's end never touches another model.
   */
  retryRelease(ref: SessionModelRef): void {
    if (this.stopped) return;
    const wanted = this.releaseWhenFree.get(keyOf(ref));
    if (wanted && !this.deps.inUse(wanted)) this.release(wanted);
  }

  /**
   * A session left `ref` for another server (REL-220): the model stays loaded (CONN-120), so an older wish to unload it
   * once nobody uses it is gone.
   */
  keep(ref: SessionModelRef): void {
    this.releaseWhenFree.delete(keyOf(ref));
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
    if (!shown || this.stopped) return;
    // Turns still wait for their reply on it (CONN-140): it stays shown for them.
    const w = this.replyWaits.get(k);
    if (w) this.deps.publish({ ...ref, status: "loading", since: w.since, untilReply: true });
    else this.deps.publish({ ...ref, status: "done" });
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
    } else if (typeOf(c) === "omlx") {
      // oMLX answers when the load ended: shown loading until then. A load already under way (another client,
      // oMLX's own preload) is followed, not asked for twice. The app never owns an oMLX model: its unload aborts
      // the requests of every client on the model, and oMLX evicts models by its own memory limit.
      this.show(ref, load);
      if (model.loading) {
        await this.untilOmlxLoaded(c, apiKey, ref);
      } else if ((await omlxLoad(c, apiKey, ref.modelId, this.deps.options?.timeoutMs)) === "unsupported") {
        this.noLoadRoute.add(routeKey(c));
        load.noRoute = true;
        return;
      }
    } else {
      const started = await llamaLoadStart(c, apiKey, ref.modelId, this.deps.options);
      if (started === "unsupported") {
        this.noLoadRoute.add(routeKey(c));
        load.noRoute = true;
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
    if (load.status === "loading") return;
    load.status = "loading";
    load.since = Date.now();
    delete load.error;
    if (!this.stopped) this.deps.publish({ ...ref, status: "loading", since: load.since });
  }

  /** Follows a load oMLX runs already until the model is in memory. */
  private async untilOmlxLoaded(c: ConnectionConfig, apiKey: string | undefined, ref: SessionModelRef): Promise<void> {
    const until = Date.now() + (this.deps.options?.timeoutMs ?? 600_000);
    const pollMs = this.deps.options?.pollMs ?? 1000;
    for (;;) {
      // A refused key or a model gone from the list ends the wait at once; a status that could not be read is retried.
      const st = await omlxLoadProgress(c, apiKey, ref.modelId, 3000);
      if (st === "loaded") return;
      if (st === "unloaded") throw new DaemonError("model_load_failed", { connectionId: ref.connectionId, modelId: ref.modelId }, "the server did not load the model");
      if (Date.now() >= until || this.stopped) throw new DaemonError("model_load_failed", { connectionId: ref.connectionId, modelId: ref.modelId }, "the load did not end in time");
      await Bun.sleep(pollMs);
    }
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

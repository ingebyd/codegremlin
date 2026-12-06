// Models one can run on, by connection (CONN-040, DESIGN-SPEC 7.5, 10): the model menu's groups and the
// lookup of a model reference (`{connectionId, modelId}`) for the composer, the new session form and the
// defaults. Built from the connections, their scans and the server search; a daemon from before M4
// (no connections) gives one group from its `models`, as in M2. A model whose profile sets a context shows
// that size (POLISH-066): the one its sessions count with.
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { modelLoadKey } from "@code-gremlin/client";
import type { ConnectionInfo, ConnectionModels, ConnectionType, DiscoveredServer, ModelInfo, ModelLoadState, ModelProfileEntry, ModelsState, ServerHint, SessionMeta, SessionModelRef } from "@code-gremlin/client";
import { useDaemonState, useModels, useProviderConnections } from "@code-gremlin/client/react";
import type { ConnectionsState, DiscoveryState } from "@code-gremlin/client";
import { connectionAddress, connectionName, isLlamaApp } from "./connection";
import type { ModelMenuGroup } from "./ModelMenu";

export type ModelRef = SessionModelRef;

export const sameRef = (a: ModelRef | null | undefined, b: ModelRef | null | undefined) =>
  !!a && !!b && a.connectionId === b.connectionId && a.modelId === b.modelId;

/**
 * A model as the pickers see it: its context is the profile's when the profile sets one; `loading` while the
 * daemon loads it on a pick (CONN-120).
 */
export type CatalogModel = ModelInfo & { contextFromProfile?: boolean; loading?: boolean };

/** A connection as the pickers see it. */
export interface CatalogEntry {
  /** Connection id (`local` for a daemon from before M4). */
  id: string;
  name: string;
  /** Its server answers and lists models (cloud: the key is there and the provider answers). */
  online: boolean;
  /** Models a session can run on (no embedding models, none the server does not serve now). */
  models: readonly CatalogModel[];
  /** Its scan has not come yet: whether it lists a model is not known. */
  checking?: boolean;
  /**
   * Every model of its scan, those a session cannot run on now included (LM Studio with just-in-time loading off
   * lists an unloaded model as not servable): what a model's status dot reads (CONN-141).
   */
  inventory?: readonly CatalogModel[];
}

export interface ModelCatalog {
  /** The daemon sends no connections (before M4): one group, `create` names no connection. */
  legacy: boolean;
  entries: readonly CatalogEntry[];
  /** Groups of the model menu: connections, then servers found without one, then installed servers that are off. */
  groups: readonly ModelMenuGroup[];
  /** The model of a reference, when its connection is online and lists it. */
  find(ref: ModelRef | null | undefined): { entry: CatalogEntry; model: CatalogModel } | null;
  /** The reference's connection exists and its scan has not come yet (a saved choice waits for it). */
  pending(ref: ModelRef | null | undefined): boolean;
  /** The connection of a reference (its name and whether it answers), known or not. */
  connection(connectionId: string): { name: string; online: boolean };
  /**
   * The model of a reference in its connection's whole scan (one it cannot run on now included), when the
   * connection is online: its loaded state for the status dot (CONN-141).
   */
  status(ref: ModelRef): CatalogModel | undefined;
}

export interface CatalogInput {
  connections: ConnectionsState;
  scans: Readonly<Record<string, ConnectionModels>>;
  discovery: DiscoveryState;
  /** The daemon's `models`: the one group of a daemon from before M4. */
  models: ModelsState;
  /** Stored model profiles: a context set there is the model's size here. */
  profiles?: readonly ModelProfileEntry[];
  /** Loads on a pick (CONN-120) by `modelLoadKey`: a model loading shows «Загружается…». */
  modelLoads?: Readonly<Record<string, ModelLoadState>>;
}

/** The context a model's profile sets, if any (SPEC 4.3). */
export function profileContext(profiles: readonly ModelProfileEntry[] | undefined, connectionId: string, modelId: string): number | undefined {
  return profiles?.find((p) => p.connectionId === connectionId && p.modelId === modelId)?.profile.contextWindow;
}

/** Models a session can run on. */
export const chatModels = (models: readonly ModelInfo[]) => models.filter((m) => m.type !== "embedding" && m.servable !== false);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Port of a URL on this computer (with the scheme's default), else null. */
export function loopbackPort(url: string): number | null {
  try {
    const u = new URL(url);
    if (!LOOPBACK.has(u.hostname)) return null;
    return Number(u.port || (u.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

/** The hint under a server that is off (its code from the daemon, else by its kind). */
function offHint(t: TFunction, hint: ServerHint | undefined, c: { type?: string; url: string }): string {
  if (hint?.code === "lmstudio_server_off") return t("modelMenu.hints.lmstudio_server_off");
  if (hint?.code === "llama_app_off") return t("modelMenu.offHintLlama");
  if (hint?.code === "auth_required") return t("modelMenu.hints.auth_required");
  if (c.type === "llama.app" || isLlamaApp(c.url)) return t("modelMenu.offHintLlama");
  if (c.type === "lmstudio") return t("modelMenu.hints.lmstudio_server_off");
  return t("modelMenu.offHint", { address: connectionAddress(c.url) });
}

function connectionGroup(
  t: TFunction,
  c: ConnectionInfo,
  scan: ConnectionModels | undefined,
  profiles: readonly ModelProfileEntry[] | undefined,
  loads: Readonly<Record<string, ModelLoadState>> | undefined,
): { entry: CatalogEntry; group: ModelMenuGroup } {
  const address = connectionAddress(c.url);
  const base = { id: c.id, name: c.displayName };
  if (c.kind === "cloud" && !c.hasKey) {
    return {
      entry: { ...base, online: false, models: [] },
      group: { ...base, state: "off", meta: t("modelMenu.noKey"), models: [], hint: t("modelMenu.hints.noKey") },
    };
  }
  // Not scanned yet (after a start or a change of its URL): only a scan says what this server has. The
  // daemon's `models` are not used for it: they may still be about its old address.
  if (!scan) {
    return {
      entry: { ...base, online: false, models: [], checking: true },
      group: { ...base, state: "online", address, models: [], hint: t("modelMenu.checking") },
    };
  }
  if (!scan.online) {
    // Only an explicit `auth_required` blames the key (a 500 or a broken list is not about it).
    const auth = scan?.hint?.code === "auth_required";
    return {
      entry: { ...base, online: false, models: [] },
      group: {
        ...base,
        state: "off",
        meta: c.kind === "cloud" ? t(auth ? "modelMenu.needsKey" : "modelMenu.notAnswering") : undefined,
        models: [],
        hint: c.kind === "cloud" ? t(auth ? "modelMenu.hints.auth_required" : "modelMenu.hints.cloudOff") : offHint(t, scan?.hint, c),
      },
    };
  }
  const shown = (m: ModelInfo): CatalogModel => {
    const context = profileContext(profiles, c.id, m.id);
    const withContext: CatalogModel = context === undefined ? m : { ...m, contextWindow: context, contextKnown: true, contextFromProfile: true };
    return loads?.[modelLoadKey(c.id, m.id)]?.status === "loading" ? { ...withContext, loading: true } : withContext;
  };
  const models = chatModels(scan.models).map(shown);
  return {
    entry: { ...base, online: true, models, inventory: scan.models.map(shown) },
    group: { ...base, state: "online", address, models, hint: models.length === 0 ? t("modelMenu.noModels") : undefined },
  };
}

const SERVER_NAMES: Record<DiscoveredServer["server"], string> = {
  "llama.app": "llama.app",
  lmstudio: "LM Studio",
  omlx: "oMLX",
  ollama: "Ollama",
  "llama-server": "llama-server",
  "openai-compatible": "",
};

export function buildCatalog(t: TFunction, input: CatalogInput): ModelCatalog {
  const { connections, scans, discovery, models } = input;
  const entries: CatalogEntry[] = [];
  const groups: ModelMenuGroup[] = [];
  const legacy = !connections.loaded;
  if (legacy) {
    const name = connectionName(models.llmUrl);
    const address = connectionAddress(models.llmUrl);
    if (!models.llmOnline) {
      entries.push({ id: "local", name, online: false, models: [] });
      groups.push({ id: "local", name, state: "off", models: [], hint: offHint(t, undefined, { url: models.llmUrl ?? "" }) });
    } else {
      const list = chatModels(models.models);
      entries.push({ id: "local", name, online: true, models: list });
      groups.push({ id: "local", name, state: "online", address, models: list, hint: list.length === 0 ? t("modelMenu.noModels") : undefined });
    }
  } else {
    for (const c of connections.list) {
      const { entry, group } = connectionGroup(t, c, scans[c.id], input.profiles, input.modelLoads);
      entries.push(entry);
      groups.push(group);
    }
    // Servers on this computer that are not connections yet: found ones, then installed ones that are off.
    const known = new Set(connections.list.map((c) => c.id));
    const found = discovery.servers.filter((x) => !x.connectionId || !known.has(x.connectionId));
    for (const x of found) {
      const name = SERVER_NAMES[x.server] || connectionAddress(x.url);
      // A server that wants a key (CONN-169): a row that opens the connection form with its type and address.
      if (x.authRequired) {
        groups.push({
          id: `found:${x.url}`,
          name,
          state: "off",
          meta: t("modelMenu.needsKey"),
          models: [],
          setup: { label: t("serverKey.row", { name }), title: t("serverKey.title"), server: { type: x.type, url: x.url } },
        });
      } else groups.push({ id: `found:${x.url}`, name, state: "online", address: connectionAddress(x.url), models: [], hint: t("modelMenu.hints.found") });
    }
    const shown = new Set([...found.map((x) => x.port), ...connections.list.map((c) => loopbackPort(c.url)).filter((p): p is number => p !== null)]);
    for (const h of discovery.hints) {
      const port = Number(h.params?.port);
      if (shown.has(port)) continue;
      const name = h.code === "lmstudio_server_off" ? "LM Studio" : h.code === "llama_app_off" ? "llama.app" : `127.0.0.1:${port}`;
      groups.push({ id: `hint:${h.code}:${port}`, name, state: "off", models: [], hint: offHint(t, h, { url: `http://127.0.0.1:${port}/v1` }) });
    }
  }
  const find = (ref: ModelRef | null | undefined) => {
    if (!ref) return null;
    const entry = legacy ? entries[0] : entries.find((e) => e.id === ref.connectionId);
    const model = entry?.online ? entry.models.find((m) => m.id === ref.modelId) : undefined;
    return entry && model ? { entry, model } : null;
  };
  const connection = (id: string) => {
    const entry = legacy ? entries[0] : entries.find((e) => e.id === id);
    return entry ? { name: entry.name, online: entry.online } : { name: id, online: false };
  };
  const status = (ref: ModelRef) => {
    const entry = legacy ? entries[0] : entries.find((e) => e.id === ref.connectionId);
    return entry?.online ? (entry.inventory ?? entry.models).find((m) => m.id === ref.modelId) : undefined;
  };
  const pending = (ref: ModelRef | null | undefined) => !legacy && !!ref && !!entries.find((e) => e.id === ref.connectionId)?.checking;
  return { legacy, entries, groups, find, pending, connection, status };
}

export function useModelCatalog(): ModelCatalog {
  const { t } = useTranslation();
  const connections = useProviderConnections();
  const scans = useDaemonState((s) => s.connectionModels);
  const discovery = useDaemonState((s) => s.discovery);
  const models = useModels();
  const profiles = useDaemonState((s) => s.profiles.list);
  const modelLoads = useDaemonState((s) => s.modelLoads);
  return useMemo(
    () => buildCatalog(t, { connections, scans, discovery, models, profiles, modelLoads }),
    [t, connections, scans, discovery, models, profiles, modelLoads],
  );
}

/**
 * The model a new session starts with when nothing else says: the model of the most recently created
 * session, if its connection still lists it; otherwise none («Выбрать модель»).
 */
export function lastUsedModel(sessions: readonly SessionMeta[], catalog: ModelCatalog): ModelRef | null {
  let latest: SessionMeta | undefined;
  for (const s of sessions) if (!latest || s.createdAt > latest.createdAt) latest = s;
  return latest && catalog.find(latest.model) ? latest.model : null;
}

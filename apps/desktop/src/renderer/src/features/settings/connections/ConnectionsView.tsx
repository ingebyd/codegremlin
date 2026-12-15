// «Подключения» (DESIGN-SPEC 11.2, screen 5): the header with «Добавить вручную» and «Найти серверы»,
// the servers (connections, then servers found on 127.0.0.1 that are not connections yet, then
// installed servers that are off) with the model table of an expanded one, and the slot for the
// defaults. Presentational: data and actions come through props (connected.tsx, the stand). A model whose
// profile sets a context shows that size with «из профиля» (POLISH-071), as the model menu does.
import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, Radar } from "lucide-react";
import { useTranslation } from "react-i18next";
import { placeOf } from "@code-gremlin/client";
import type { ConnectionInfo, ConnectionModels, DiscoveredServer, LanScan, ModelInfo, ModelProfileEntry, ServerHint, ClientError } from "@code-gremlin/client";
import { profileContext } from "@/features/composer/catalog";
import { useFormat } from "@/i18n/format";
import { Button, Icon, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { errorText } from "./errors";
import s from "./Connections.module.css";

/** A model's place in the defaults (the «Роль» column). */
export interface ModelRef {
  connectionId: string;
  modelId: string;
}

/** What is under way: buttons wait, texts say so. */
export interface ConnectionsBusy {
  finding?: boolean;
  /** Connections being scanned («Обновить список»). */
  refreshing?: ReadonlySet<string>;
  /** Model loads and unloads by `modelKey`. */
  models?: Readonly<Record<string, "loading" | "unloading">>;
  /** Found servers being added, by URL. */
  adding?: ReadonlySet<string>;
}

export const modelKey = (connectionId: string, modelId: string) => `${connectionId}\n${modelId}`;

export interface ConnectionsViewProps {
  connections: readonly ConnectionInfo[];
  /** Scan of each connection by id; absent: not looked at yet. */
  models: Readonly<Record<string, ConnectionModels>>;
  /** Servers found on 127.0.0.1; those with `connectionId` are shown as their connection. */
  found: readonly DiscoveredServer[];
  /** The search on the local network (CONN-252): its servers are listed, its progress while `lanStatus`. */
  lan?: LanScan | null;
  /** Show how the search on the local network goes, or how it ended. */
  lanStatus?: boolean;
  /** Absent: the daemon cannot look there (before protocol 61), no button. */
  onFindLan?(): void;
  onCancelLan?(): void;
  /** Installed servers that are off and have no connection. */
  hints: readonly ServerHint[];
  expanded: ReadonlySet<string>;
  busy?: ConnectionsBusy;
  /** The last failure of an action on a connection, by connection id. */
  errors?: Readonly<Record<string, ClientError>>;
  /** «Найти серверы» failed. */
  findError?: ClientError | null;
  /** «Добавить» on a found server failed, by its URL. */
  foundErrors?: Readonly<Record<string, ClientError>>;
  roles?: { main?: ModelRef | null; chips?: ModelRef | null };
  onToggle(id: string): void;
  onFindServers(): void;
  onAddManual(): void;
  onAddFound(server: DiscoveredServer): void;
  onRefresh(id: string): void;
  onProfile(id: string): void;
  onLimit(id: string, limit: number | null): void;
  onLoad(id: string, modelId: string): void;
  onUnload(id: string, modelId: string): void;
  /** Footer link of an expanded connection that opens its settings («Настроить»). */
  onEdit?(id: string): void;
  /** The add form, first in the list while open. */
  addForm?: ReactNode;
  /** The settings of a connection under its footer while open. */
  editForm?(id: string): ReactNode;
  /** «По умолчанию для новых сессий». */
  defaults?: ReactNode;
  /**
   * A daemon from before M4 (POLISH-066): it knows no connections, so there is no «Добавить вручную» and
   * no «Найти серверы» (POLISH-071), only a note that it is outdated (the strip over the window offers the restart).
   */
  outdated?: boolean;
  /** Stored model profiles: a context set there is the size the model table shows (POLISH-071). */
  profiles?: readonly ModelProfileEntry[];
}

/**
 * Run limits the menu offers, the same for local and cloud connections: a short list that fits
 * without scrolling. The daemon takes 1 to 64; a stored limit not among these (16 set in
 * config.json) is added in its place by size, so it is shown and kept, not lost.
 */
const LIMITS = [1, 2, 3, 4, 6, 8];

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Port of a connection to this computer (with the scheme's default), else null. */
function loopbackPort(c: ConnectionInfo): number | null {
  try {
    const u = new URL(c.url);
    if (!LOOPBACK.has(u.hostname)) return null;
    return Number(u.port || (u.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

/** 65536 → «64k»; a size that is not whole kilo-tokens keeps one decimal. */
export function contextLabel(tokens: number): string {
  const k = tokens / 1024;
  return Number.isInteger(k) ? String(k) : String(Math.round(k * 10) / 10);
}

export function ConnectionsView(p: ConnectionsViewProps) {
  const { t } = useTranslation();
  const known = new Set(p.connections.map((c) => c.id));
  const fresh = (list: readonly DiscoveredServer[]) => list.filter((x) => !x.connectionId || !known.has(x.connectionId));
  const found = fresh(p.found);
  const lanFound = fresh(p.lan?.servers ?? []);
  // A hint about a port that a found server or a connection to this computer already shows is left out.
  const shownPorts = new Set([...found.map((x) => x.port), ...p.connections.map(loopbackPort).filter((x): x is number => x !== null)]);
  const hints = p.hints.filter((h) => !shownPorts.has(Number(h.params?.port)));
  return (
    <div className={s.content}>
      <header className={s.header}>
        <div className={s.headerText}>
          <h1 className={s.title}>{t("settings.sections.connections")}</h1>
          <p className={s.subtitle}>{t("settingsConnections.subtitle")}</p>
        </div>
        {!p.outdated && (
          <>
            <Button className={s.manual} onClick={p.onAddManual}>
              {t("settingsConnections.addManual")}
            </Button>
            {p.onFindLan && (
              <Button className={s.manual} disabled={p.lan?.state === "running"} onClick={p.onFindLan}>
                {t("lan.find")}
              </Button>
            )}
            <Button variant="primary" icon={Radar} disabled={p.busy?.finding} onClick={p.onFindServers}>
              {t(p.busy?.finding ? "settingsConnections.findingServers" : "settingsConnections.findServers")}
            </Button>
          </>
        )}
      </header>
      {p.outdated && (
        <p className={s.outdated} role="note">
          {t("connectionKind.outdated")}
        </p>
      )}
      {p.lan && p.lanStatus && <LanStatus scan={p.lan} onCancel={p.onCancelLan} />}
      {p.findError && (
        <p className={s.error} role="alert">
          {errorText(t, p.findError)}
        </p>
      )}
      <div className={s.list} data-stroke="line" data-edge="bottom">
        {p.addForm}
        {p.connections.map((c) => (
          <ConnectionRow key={c.id} connection={c} scan={p.models[c.id]} {...p} />
        ))}
        {found.map((x) => (
          <FoundRow key={x.url} server={x} adding={p.busy?.adding?.has(x.url)} error={p.foundErrors?.[x.url]} onAdd={() => p.onAddFound(x)} />
        ))}
        {lanFound.map((x) => (
          <FoundRow key={x.url} server={x} lan adding={p.busy?.adding?.has(x.url)} error={p.foundErrors?.[x.url]} onAdd={() => p.onAddFound(x)} />
        ))}
        {hints.map((h) => (
          <HintRow key={`${h.code}:${String(h.params?.port)}`} hint={h} />
        ))}
      </div>
      {p.defaults}
    </div>
  );
}

/** One line: how far the search on the local network is, with «Отменить», then what it ended with. */
function LanStatus({ scan, onCancel }: { scan: LanScan; onCancel?(): void }) {
  const { t } = useTranslation();
  const count = scan.servers.length;
  let text: string;
  if (scan.state === "running") text = t("lan.running", { checked: scan.checked, total: scan.total });
  else if (scan.state === "cancelled") {
    const why = t(scan.failed ? "lan.failed" : "lan.cancelled");
    text = count > 0 ? `${why}. ${t("lan.found", { count })}` : why;
  }
  else if (count > 0) text = t("lan.found", { count });
  else if (window.agent?.platform === "windows") text = t(scan.networks.length === 0 ? "lan.noNetworkWindows" : "lan.nothingWindows");
  else text = t(scan.networks.length === 0 ? "lan.noNetwork" : "lan.nothing");
  return (
    <div className={s.lanStatus}>
      {/* The count changes several times a second: read out only how the search ended. */}
      <p className={s.lanText} role="status" aria-live={scan.state === "running" ? "off" : "polite"}>
        {text}
      </p>
      {scan.state === "running" && onCancel && (
        <button type="button" className={s.link} onClick={onCancel}>
          {t("lan.cancel")}
        </button>
      )}
    </div>
  );
}

type Dot = "online" | "off" | "unknown" | "ring";

function Head({
  dot,
  name,
  url,
  lan,
  state,
  warn,
  expanded,
  onToggle,
  action,
}: {
  dot: Dot;
  name: string;
  url: string;
  /** The server is on another computer of the local network (CONN-252). */
  lan?: boolean;
  state?: ReactNode;
  warn?: boolean;
  /** Absent: the row does not expand. */
  expanded?: boolean;
  onToggle?(): void;
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  const chevron = <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} className={s.chevron} />;
  return (
    <div className={s.head}>
      {onToggle ? (
        <button
          type="button"
          className={s.toggle}
          aria-expanded={expanded}
          aria-label={t(expanded ? "settingsConnections.collapse" : "settingsConnections.expand", { name })}
          onClick={onToggle}
        >
          {chevron}
        </button>
      ) : (
        <span className={s.toggle} aria-hidden>
          {chevron}
        </span>
      )}
      <span className={s.dot} data-dot={dot} />
      <span className={s.name}>{name}</span>
      <span className={s.url}>{url}</span>
      {lan && <span className={s.state}>{t("lan.place")}</span>}
      {state != null && (
        <span className={s.state} data-warn={warn || undefined}>
          {state}
        </span>
      )}
      {action}
    </div>
  );
}

function ConnectionRow({ connection: c, scan, ...p }: ConnectionsViewProps & { connection: ConnectionInfo; scan?: ConnectionModels }) {
  const { t } = useTranslation();
  const expanded = p.expanded.has(c.id);
  const error = p.errors?.[c.id];
  let dot: Dot;
  let state: string;
  let warn = false;
  if (c.kind === "cloud") {
    const key = t(c.hasKey ? "settingsConnections.state.keySet" : "settingsConnections.state.noKey");
    if (c.hasKey && scan && !scan.online) {
      // The key is there but the provider did not list its models (unreachable, key refused). Only an
      // explicit `auth_required` (401/403) blames the key: a 500 or a broken list is not about it.
      dot = "off";
      warn = true;
      state = `${key} · ${t(scan.hint?.code === "auth_required" ? "settingsConnections.state.authRequired" : "settingsConnections.state.notAnswering")}`;
    } else {
      dot = c.hasKey ? "online" : "ring";
      state = c.hasKey ? `${key} · ${t("settingsConnections.state.cloudRuns", { count: c.limit })}` : key;
    }
  } else if (!scan) {
    dot = "unknown";
    state = t("settingsConnections.state.checking");
  } else if (scan.online) {
    dot = "online";
    state = `${t("settingsConnections.state.models", { count: scan.models.length })} · ${t("settingsConnections.state.runs", { count: c.limit })}`;
  } else {
    dot = "off";
    warn = true;
    state = t(
      scan.hint?.code === "auth_required"
        ? "settingsConnections.state.authRequired"
        : scan.hint
          ? "settingsConnections.state.serverOff"
          : "settingsConnections.state.notAnswering",
    );
  }
  return (
    <section className={s.server} data-stroke="line" data-edge="top" aria-label={c.displayName}>
      <Head dot={dot} name={c.displayName} url={c.url} lan={placeOf(c.url) === "network"} state={state} warn={warn} expanded={expanded} onToggle={() => p.onToggle(c.id)} />
      {c.kind === "local" && scan && !scan.online && <Hint hint={scan.hint} />}
      {expanded && (
        <div className={s.body}>
          {scan?.online && <ModelTable connectionId={c.id} scan={scan} busy={p.busy} roles={p.roles} profiles={p.profiles} onLoad={p.onLoad} onUnload={p.onUnload} />}
          <Footer connection={c} {...p} />
          {error && (
            <p className={s.error} role="alert">
              {errorText(t, error)}
            </p>
          )}
          {p.editForm?.(c.id)}
        </div>
      )}
      {!expanded && error && (
        <p className={s.errorCollapsed} role="alert">
          {errorText(t, error)}
        </p>
      )}
    </section>
  );
}

function Hint({ hint }: { hint?: ServerHint }) {
  const { t } = useTranslation();
  const known = hint && (["lmstudio_server_off", "llama_app_off", "auth_required"] as const).includes(hint.code);
  return <p className={s.hint}>{t(known ? `settingsConnections.hints.${hint!.code}` : "settingsConnections.hints.unknown")}</p>;
}

function ModelTable({
  connectionId,
  scan,
  busy,
  roles,
  profiles,
  onLoad,
  onUnload,
}: {
  connectionId: string;
  scan: ConnectionModels;
  busy?: ConnectionsBusy;
  roles?: ConnectionsViewProps["roles"];
  profiles?: readonly ModelProfileEntry[];
  onLoad(id: string, modelId: string): void;
  onUnload(id: string, modelId: string): void;
}) {
  const { t } = useTranslation();
  const f = useFormat();
  const role = (m: ModelInfo) => {
    const is = (r?: ModelRef | null) => r?.connectionId === connectionId && r.modelId === m.id;
    if (is(roles?.main)) return <span className={s.roleMain}>{t("settingsConnections.model.roleMain")}</span>;
    if (is(roles?.chips)) return <span>{t("settingsConnections.model.roleChips")}</span>;
    return <span className={s.muted}>{t("settingsConnections.model.unknown")}</span>;
  };
  const size = (bytes: number) => {
    const gb = bytes / 1024 ** 3;
    return gb >= 1
      ? t("settingsConnections.size.gb", { value: f.number(gb, { maximumFractionDigits: 1 }) })
      : t("settingsConnections.size.mb", { value: f.number(bytes / 1024 ** 2, { maximumFractionDigits: 0 }) });
  };
  if (scan.models.length === 0) return <p className={s.empty}>{t("settingsConnections.model.noModels")}</p>;
  // The context each model counts with: its profile's when the profile sets one, else the server's.
  const contexts = scan.models.map((m) => profileContext(profiles, connectionId, m.id));
  const anyProfile = contexts.some((x) => x !== undefined);
  return (
    <div
      className={s.table}
      role="table"
      aria-label={t("settingsConnections.columns.model")}
      data-can-load={scan.canLoad || undefined}
      data-profile-context={anyProfile || undefined}
    >
      <div className={s.columns} role="row" data-stroke="line" data-edge="bottom">
        <span role="columnheader" className={s.cModel}>
          {t("settingsConnections.columns.model")}
        </span>
        <span role="columnheader" className={s.cContext}>
          {t("settingsConnections.columns.context")}
        </span>
        <span role="columnheader" className={s.cStatus}>
          {t("settingsConnections.columns.status")}
        </span>
        <span role="columnheader" className={s.cVision}>
          {t("settingsConnections.columns.vision")}
        </span>
        <span role="columnheader" className={s.cRole}>
          {t("settingsConnections.columns.role")}
        </span>
      </div>
      {scan.models.map((m, i) => {
        const op = busy?.models?.[modelKey(connectionId, m.id)];
        const fromProfile = contexts[i];
        const guess = fromProfile === undefined && m.contextKnown === false;
        // Size and quantization: muted after the id (the decision on CONN-039; the design has no column for them).
        const meta = [m.sizeBytes !== undefined ? size(m.sizeBytes) : null, m.quantization].filter(Boolean).join(" · ");
        const vision = m.capabilities?.vision;
        return (
          <div key={m.id} className={s.row} role="row" data-stroke="line" data-edge="bottom">
            {/* The full id leads the hint: a narrow column cuts ids that differ only at the end (POLISH-071). */}
            <span role="cell" className={s.cModel} title={[m.id, m.name !== m.id ? m.name : undefined, meta].filter(Boolean).join(" · ")}>
              <span className={s.modelId}>{m.id}</span>
              {meta && <span className={s.modelMeta}>{meta}</span>}
            </span>
            <span
              role="cell"
              className={s.cContext}
              data-guess={guess || undefined}
              title={fromProfile !== undefined ? t("profileContext.title") : guess ? t("settingsConnections.context.guess") : undefined}
            >
              {t("settingsConnections.context.k", { value: contextLabel(fromProfile ?? m.contextWindow) })}
              {fromProfile !== undefined && <span className={s.contextMark}>{t("profileContext.mark")}</span>}
            </span>
            <span role="cell" className={s.cStatus}>
              {op ? (
                <span className={s.statusText}>{t(op === "loading" ? "settingsConnections.model.loading" : "settingsConnections.model.unloading")}</span>
              ) : m.loaded === undefined ? (
                <span className={s.muted}>{t("settingsConnections.model.unknown")}</span>
              ) : (
                <>
                  <span className={s.modelDot} data-loaded={m.loaded || undefined} />
                  <span className={s.statusText}>{t(m.loaded ? "settingsConnections.model.loaded" : "settingsConnections.model.notLoaded")}</span>
                </>
              )}
              {scan.canLoad && !op && m.loaded !== undefined && !m.instanceOf ? (
                <button
                  type="button"
                  className={s.loadLink}
                  onClick={() => (m.loaded ? onUnload(connectionId, m.id) : onLoad(connectionId, m.id))}
                >
                  {t(m.loaded ? "settingsConnections.model.unload" : "settingsConnections.model.load")}
                </button>
              ) : null}
            </span>
            <span role="cell" className={s.cVision}>
              {vision === undefined ? <span className={s.muted}>{t("settingsConnections.model.unknown")}</span> : t(vision ? "settingsConnections.model.yes" : "settingsConnections.model.no")}
            </span>
            <span role="cell" className={s.cRole}>
              {role(m)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function Footer({ connection: c, ...p }: ConnectionsViewProps & { connection: ConnectionInfo }) {
  const { t } = useTranslation();
  const refreshing = p.busy?.refreshing?.has(c.id);
  const defaultLimit = c.kind === "cloud" ? 8 : 2;
  const items: MenuEntry[] = [
    { id: "default", label: t("settingsConnections.limitDefault", { count: defaultLimit }) },
    { kind: "separator", id: "sep" },
    ...[...new Set([...LIMITS, ...(c.maxConcurrent !== undefined ? [c.maxConcurrent] : [])])].sort((a, b) => a - b).map((n) => ({ id: String(n), label: String(n) })),
  ];
  return (
    <div className={s.footer}>
      <button type="button" className={s.link} disabled={refreshing} onClick={() => p.onRefresh(c.id)}>
        {t(refreshing ? "settingsConnections.refreshing" : "settingsConnections.refresh")}
      </button>
      <button type="button" className={s.link2} onClick={() => p.onProfile(c.id)}>
        {t("settingsConnections.profile")}
      </button>
      {p.onEdit && (
        <button type="button" className={s.link2} onClick={() => p.onEdit!(c.id)}>
          {t("settingsConnections.edit")}
        </button>
      )}
      <span className={s.spacer} />
      <span className={s.limitLabel}>{t("settingsConnections.limit")}</span>
      <Dropdown
        label={t("settingsConnections.limit")}
        items={items}
        selected={c.maxConcurrent === undefined ? "default" : String(c.maxConcurrent)}
        align="right"
        menuWidth={180}
        onSelect={(id) => p.onLimit(c.id, id === "default" ? null : Number(id))}
      >
        <span className={s.limitValue}>{c.limit}</span>
      </Dropdown>
    </div>
  );
}

function FoundRow({ server, lan, adding, error, onAdd }: { server: DiscoveredServer; lan?: boolean; adding?: boolean; error?: ClientError; onAdd(): void }) {
  const { t } = useTranslation();
  const state = server.authRequired
    ? t("settingsConnections.state.authRequired")
    : server.modelCount !== undefined
      ? `${t("settingsConnections.state.found")} · ${t("settingsConnections.state.models", { count: server.modelCount })}`
      : t("settingsConnections.state.found");
  return (
    <section className={s.server} data-stroke="line" data-edge="top" aria-label={t(`settingsConnections.servers.${server.server}`)}>
      <Head
        dot="ring"
        name={t(`settingsConnections.servers.${server.server}`)}
        url={server.url}
        lan={lan}
        state={state}
        action={
          <Button size="xs" className={s.addFound} disabled={adding} onClick={onAdd}>
            {t(lan ? "lan.connect" : "settingsConnections.add")}
          </Button>
        }
      />
      {error && (
        <p className={s.errorCollapsed} role="alert">
          {errorText(t, error)}
        </p>
      )}
    </section>
  );
}

function HintRow({ hint }: { hint: ServerHint }) {
  const { t } = useTranslation();
  const port = Number(hint.params?.port);
  const name = hint.code === "lmstudio_server_off" ? "LM Studio" : hint.code === "llama_app_off" ? "llama.app" : "";
  return (
    <section className={s.server} data-stroke="line" data-edge="top" aria-label={name}>
      <Head dot="off" name={name} url={Number.isFinite(port) ? `http://127.0.0.1:${port}/v1` : ""} state={t("settingsConnections.state.serverOff")} warn />
      <Hint hint={hint} />
    </section>
  );
}

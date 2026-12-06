// «MCP» (MCP-051; not drawn in design.pen, built from screen 5's components by the plan's Decisions): the
// global servers with their state and error, the tool list of an expanded one, restart, edit, sign-in;
// the open session's project servers from `.mcp.json` with approval and revocation; how tools reach the
// model. Presentational: data and actions come through props (connected.tsx, the stand).
import type { ReactNode } from "react";
import { Braces, ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ClientError, McpServerInfo, McpServerState, McpToolInfo, McpToolMode, McpToolSettings } from "@code-gremlin/client";
import { Button, Icon, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { SettingsBlock, SettingsError, SettingsPage, SettingsRow, TextValue } from "../SettingsRows";
import c from "../connections/Connections.module.css";
import { AccessLabel } from "./Access";
import { mcpErrorText } from "./errors";
import { ThresholdField } from "./ThresholdField";
import s from "./Mcp.module.css";

/** Key of a server in the section's maps: scope and name. */
export const serverKey = (x: { scope: string; name: string }) => `${x.scope}\n${x.name}`;

/** The tools of an expanded server. */
export interface ToolsEntry {
  loading?: boolean;
  tools?: readonly McpToolInfo[];
  error?: ClientError;
}

/** A sign-in of a server started here: pending until the browser comes back. */
export interface LoginView {
  status: "pending" | "done" | "failed";
  error?: ClientError;
}

export type ServerBusy = "restart" | "login" | "logout" | "approve" | "revoke";

export interface McpProjectView {
  /** The project's folder name and path as «~/dev/…». */
  name: string;
  path: string;
  /** Its `.mcp.json` servers; absent while the list is read. */
  servers?: readonly McpServerInfo[];
  /** `.mcp.json` could not be read, or the list failed. */
  error?: ClientError | null;
}

export interface McpViewProps {
  /** Global servers, each with its state for the open session's folder. */
  servers: readonly McpServerInfo[];
  /** False until the daemon sent the list. */
  loaded: boolean;
  /** The open session's project; null: no session open. */
  project: McpProjectView | null;
  expanded: ReadonlySet<string>;
  tools: Readonly<Record<string, ToolsEntry>>;
  /** Failure of the last action on a server. */
  errors?: Readonly<Record<string, ClientError>>;
  busy?: Readonly<Record<string, ServerBusy>>;
  logins?: Readonly<Record<string, LoginView>>;
  settings: McpToolSettings | null;
  settingsError?: ClientError | null;
  onToggle(server: McpServerInfo): void;
  onRestart(server: McpServerInfo): void;
  onEdit(server: McpServerInfo): void;
  onLogin(server: McpServerInfo): void;
  onLogout(server: McpServerInfo): void;
  /** «Открыть страницу входа снова» of a pending sign-in. */
  onOpenLogin(server: McpServerInfo): void;
  onApprove(server: McpServerInfo): void;
  onRevoke(server: McpServerInfo): void;
  onAdd(): void;
  /** «Редактировать JSON» (MCP-182); absent: not offered (a daemon before protocol 45). */
  onEditJson?(): void;
  onMode(mode: McpToolMode): void;
  /** A new threshold; null: what was typed is not a whole number from 1 to 1000 (not sent). */
  onThreshold(value: number | null): void;
  /** The add form, first in the global list while open. */
  addForm?: ReactNode;
  /** The form of a global server under its footer while open. */
  editForm?(name: string): ReactNode;
  /** The daemon limits servers to projects (MCP-181, protocol 44): «Глобальный» / «N проектов» shown. Default true. */
  access?: boolean;
}

const MODES: readonly McpToolMode[] = ["auto", "direct", "code"];

export function McpView(p: McpViewProps) {
  const { t } = useTranslation();
  return (
    <SettingsPage
      title={t("settings.sections.mcp")}
      subtitle={t("settingsMcp.subtitle")}
      actions={
        <>
          {p.onEditJson && (
            <Button icon={Braces} onClick={p.onEditJson}>
              {t("mcpJson.open")}
            </Button>
          )}
          <Button variant="primary" icon={Plus} onClick={p.onAdd}>
            {t("settingsMcp.add")}
          </Button>
        </>
      }
    >
      <SettingsBlock title={t("settingsMcp.global.title")}>
        <div className={c.list} data-stroke="line" data-edge="bottom" role="list" aria-label={t("settingsMcp.global.title")}>
          {p.addForm && <section className={c.server} data-stroke="line" data-edge="top">{p.addForm}</section>}
          {p.servers.map((x) => (
            <ServerRow key={serverKey(x)} server={x} {...p} />
          ))}
          {p.loaded && p.servers.length === 0 && !p.addForm && (
            <p className={s.emptyRow} data-stroke="line" data-edge="top">
              {t("settingsMcp.global.empty")}
            </p>
          )}
        </div>
      </SettingsBlock>
      <ProjectBlock {...p} />
      <DeliveryBlock {...p} />
    </SettingsPage>
  );
}

function ProjectBlock(p: McpViewProps) {
  const { t } = useTranslation();
  const project = p.project;
  return (
    <SettingsBlock title={t("settingsMcp.project.title")}>
      <p className={s.note}>{t("settingsMcp.project.note")}</p>
      {!project ? (
        <p className={s.emptyRow}>{t("settingsMcp.project.noSession")}</p>
      ) : (
        <section className={s.project} aria-label={project.name}>
          <div className={s.projectHead}>
            <span className={s.projectName}>{project.name}</span>
            <span className={s.projectPath}>{project.path}</span>
          </div>
          {project.error && <SettingsError>{mcpErrorText(t, project.error)}</SettingsError>}
          {!project.servers ? (
            !project.error && <p className={s.emptyRow}>{t("settingsMcp.project.loading")}</p>
          ) : project.servers.length === 0 ? (
            !project.error && <p className={s.emptyRow}>{t("settingsMcp.project.empty")}</p>
          ) : (
            <div className={c.list} data-stroke="line" data-edge="bottom" role="list" aria-label={project.name}>
              {project.servers.map((x) => (
                <ServerRow key={serverKey(x)} server={x} {...p} />
              ))}
            </div>
          )}
        </section>
      )}
    </SettingsBlock>
  );
}

type Dot = "online" | "off" | "unknown" | "ring" | "error";

function dotOf(state: McpServerState): Dot {
  switch (state.status) {
    case "ready":
      return "online";
    case "starting":
      return "unknown";
    case "idle":
      return "ring";
    case "error":
      return "error";
    default:
      return "off";
  }
}

/** What the head shows after the name: the command line, or the address. */
export function serverTarget(x: McpServerInfo): string {
  return x.transport === "stdio" ? [x.command ?? "", ...(x.args ?? [])].filter(Boolean).join(" ") : (x.url ?? "");
}

function ServerRow({ server: x, ...p }: McpViewProps & { server: McpServerInfo }) {
  const { t } = useTranslation();
  const key = serverKey(x);
  const project = x.scope === "project";
  const pending = project && x.approved !== true;
  const expanded = !pending && p.expanded.has(key);
  const state = x.state;
  const http = x.transport !== "stdio";
  const busy = p.busy?.[key];
  const login = p.logins?.[key];
  const error = p.errors?.[key];
  const warn = state.status === "error" || state.status === "needs_auth" || state.status === "needs_approval";
  let stateText = t(`settingsMcp.state.${state.status === "ready" ? "starting" : state.status}`);
  if (state.status === "ready") stateText = t("settingsMcp.state.tools", { count: state.toolCount ?? 0 });
  if (http && x.signedIn && state.status !== "needs_auth") stateText = `${t("settingsMcp.state.signedIn")} · ${stateText}`;
  // The state's own error: always under the head (also collapsed); `mcp_needs_approval` and `mcp_unauthorized` say no more than the state.
  const stateError = state.error && state.status !== "needs_approval" && state.error.code !== "mcp_unauthorized" ? state.error : null;

  const action = pending ? (
    <Button size="xs" className={c.addFound} disabled={busy === "approve"} onClick={() => p.onApprove(x)}>
      {t("settingsMcp.actions.approve")}
    </Button>
  ) : state.status === "needs_auth" && http && !expanded ? (
    <Button size="xs" className={c.addFound} disabled={busy === "login"} onClick={() => p.onLogin(x)}>
      {t("settingsMcp.actions.login")}
    </Button>
  ) : null;

  const chevron = <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} className={c.chevron} />;
  return (
    <section className={c.server} data-stroke="line" data-edge="top" role="listitem" aria-label={x.name}>
      <div className={c.head}>
        {pending ? (
          <span className={c.toggle} aria-hidden>
            {chevron}
          </span>
        ) : (
          <button
            type="button"
            className={c.toggle}
            aria-expanded={expanded}
            aria-label={t(expanded ? "settingsMcp.collapse" : "settingsMcp.expand", { name: x.name })}
            onClick={() => p.onToggle(x)}
          >
            {chevron}
          </button>
        )}
        <span className={`${c.dot} ${s.dot}`} data-dot={dotOf(state)} />
        <span className={c.name}>{x.name}</span>
        {!project && p.access !== false && <AccessLabel projects={x.projects} />}
        <span className={c.url} title={serverTarget(x)}>
          {serverTarget(x)}
        </span>
        <span className={c.state} data-warn={warn || undefined}>
          {stateText}
        </span>
        {action}
      </div>
      {project && x.shadowsGlobal && <p className={c.hint}>{t("settingsMcp.project.shadows")}</p>}
      {stateError && <StateError error={stateError} />}
      {expanded && (
        <div className={c.body}>
          {/* A server that wants a sign-in or failed has no tools to show (its state says why). */}
          {state.status !== "needs_auth" && state.status !== "error" && <ToolsTable entry={p.tools[key]} />}
          <div className={c.footer}>
            <button type="button" className={c.link} disabled={busy === "restart"} onClick={() => p.onRestart(x)}>
              {t(busy === "restart" ? "settingsMcp.actions.restarting" : "settingsMcp.actions.restart")}
            </button>
            {!project && (
              <button type="button" className={c.link2} onClick={() => p.onEdit(x)}>
                {t("settingsMcp.actions.edit")}
              </button>
            )}
            {http &&
              (x.signedIn ? (
                <button type="button" className={c.link2} disabled={busy === "logout"} onClick={() => p.onLogout(x)}>
                  {t("settingsMcp.actions.logout")}
                </button>
              ) : (
                <button type="button" className={c.link2} disabled={busy === "login"} onClick={() => p.onLogin(x)}>
                  {t("settingsMcp.actions.login")}
                </button>
              ))}
            {project && (
              <button type="button" className={c.link2} disabled={busy === "revoke"} onClick={() => p.onRevoke(x)}>
                {t("settingsMcp.actions.revoke")}
              </button>
            )}
          </div>
          {!project && p.editForm?.(x.name)}
        </div>
      )}
      {login && <LoginLine login={login} onOpen={() => p.onOpenLogin(x)} />}
      {error && (
        <p className={c.errorCollapsed} role="alert">
          {mcpErrorText(t, error)}
        </p>
      )}
    </section>
  );
}

function StateError({ error }: { error: ClientError }) {
  const { t } = useTranslation();
  return (
    <div className={s.stateError}>
      <p className={c.errorCollapsed}>{mcpErrorText(t, error)}</p>
      {error.detail && (
        <p className={s.detail} title={error.detail}>
          {error.detail}
        </p>
      )}
    </div>
  );
}

function LoginLine({ login, onOpen }: { login: LoginView; onOpen(): void }) {
  const { t } = useTranslation();
  if (login.status === "failed")
    return (
      <p className={c.errorCollapsed} role="alert">
        {login.error ? mcpErrorText(t, login.error) : t("settingsMcp.errors.mcp_oauth_failed")}
      </p>
    );
  if (login.status === "done")
    return (
      <p className={c.hint} role="status">
        {t("settingsMcp.login.done")}
      </p>
    );
  return (
    <p className={`${c.hint} ${s.loginLine}`} role="status">
      <span>{t("settingsMcp.login.pending")}</span>
      <button type="button" className={c.link} onClick={onOpen}>
        {t("settingsMcp.login.openAgain")}
      </button>
    </p>
  );
}

function ToolsTable({ entry }: { entry?: ToolsEntry }) {
  const { t } = useTranslation();
  if (!entry || (entry.loading && !entry.tools)) return <p className={c.empty}>{t("settingsMcp.tools.loading")}</p>;
  if (entry.error && !entry.tools)
    return (
      <p className={c.error} role="alert">
        {mcpErrorText(t, entry.error)}
      </p>
    );
  const tools = entry.tools ?? [];
  if (tools.length === 0) return <p className={c.empty}>{t("settingsMcp.tools.empty")}</p>;
  return (
    <div className={c.table} role="table" aria-label={t("settingsMcp.tools.columns.name")}>
      <div className={c.columns} role="row" data-stroke="line" data-edge="bottom">
        <span role="columnheader" className={s.cTool}>
          {t("settingsMcp.tools.columns.name")}
        </span>
        <span role="columnheader" className={s.cDescription}>
          {t("settingsMcp.tools.columns.description")}
        </span>
        <span role="columnheader" className={s.cReadOnly}>
          {t("settingsMcp.tools.columns.readOnly")}
        </span>
      </div>
      {tools.map((tool) => {
        const description = tool.description?.trim() || tool.title || tool.annotations?.title || "";
        const readOnly = tool.annotations?.readOnlyHint === true;
        return (
          <div key={tool.name} className={c.row} role="row" data-stroke="line" data-edge="bottom">
            <span role="cell" className={s.cTool} title={tool.name}>
              <span className={c.modelId}>{tool.name}</span>
            </span>
            <span role="cell" className={s.cDescription} title={description || undefined}>
              {description}
            </span>
            <span role="cell" className={s.cReadOnly}>
              {readOnly ? <span className={s.readOnly}>{t("settingsMcp.tools.yes")}</span> : <span className={c.muted}>{t("settingsMcp.tools.no")}</span>}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function DeliveryBlock({ settings, settingsError, onMode, onThreshold }: McpViewProps) {
  const { t } = useTranslation();
  const items: MenuEntry[] = MODES.map((m) => ({ id: m, label: t(`settingsMcp.delivery.modes.${m}`) }));
  return (
    <SettingsBlock title={t("settingsMcp.delivery.title")}>
      {!settings ? (
        <p className={s.emptyRow}>{t("settingsMcp.delivery.loading")}</p>
      ) : (
        <>
          <SettingsRow label={t("settingsMcp.delivery.mode")} hint={t(`settingsMcp.delivery.modeHints.${settings.mode}`)}>
            <Dropdown label={t("settingsMcp.delivery.mode")} items={items} selected={settings.mode} onSelect={(id) => onMode(id as McpToolMode)} menuWidth={200}>
              <TextValue>{t(`settingsMcp.delivery.modes.${settings.mode}`)}</TextValue>
            </Dropdown>
          </SettingsRow>
          <SettingsRow
            label={t("settingsMcp.delivery.threshold")}
            hint={t(settings.mode === "auto" ? "settingsMcp.delivery.thresholdHint" : "settingsMcp.delivery.thresholdOff")}
          >
            <span className={s.fieldLine}>
              <ThresholdField value={settings.threshold} disabled={settings.mode !== "auto"} error={settingsError} onCommit={onThreshold} />
            </span>
          </SettingsRow>
        </>
      )}
      {settingsError && <SettingsError>{mcpErrorText(t, settingsError)}</SettingsError>}
    </SettingsBlock>
  );
}

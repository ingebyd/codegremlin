// «Коннекторы» (LINK-105; not drawn in design.pen, built from the «MCP» section's rows): a card per connector of
// the daemon's catalog with what it gives, its state, the tool count and how it signed in; connect by OAuth in
// the browser, sign in with a personal token, disconnect. No service logos: names and one common icon.
// Presentational: data and actions come through props (connected.tsx).
import { useEffect, useState, type FormEvent } from "react";
import { Cable } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ClientError, ConnectorInfo } from "@code-gremlin/client";
import { Button, Icon } from "@/ui";
import { SettingsBlock, SettingsInput, SettingsPage } from "../SettingsRows";
import c from "../connections/Connections.module.css";
import m from "../mcp/Mcp.module.css";
import { connectorErrorText } from "./errors";
import type { ConnectorLoginView, ConnectorPhase, DeviceCode } from "./phase";
import s from "./Connectors.module.css";

export type ConnectorBusy = "connect" | "token" | "disconnect" | "cancel";

export interface ConnectorCard {
  info: ConnectorInfo;
  phase: ConnectorPhase;
  /** A sign-in started here. */
  login?: ConnectorLoginView | null;
  busy?: ConnectorBusy | null;
  /** Failure of the last action on the connector. */
  error?: ClientError | null;
  /** The token field opened by «Войти токеном» (a token-only connector shows it while not connected anyway). */
  tokenOpen?: boolean;
  /** It has credentials (a token, OAuth tokens): a failure is retried with them. */
  credentials?: boolean;
}

export interface ConnectorsViewProps {
  /** False until the daemon sent the catalog. */
  loaded: boolean;
  cards: readonly ConnectorCard[];
  onConnect(id: string): void;
  /** «Повторить» of a failed connector with credentials: start its server again with them. */
  onRestart(id: string): void;
  /** The «MCP» section (a server of the user's own holds the connector's name). */
  onOpenMcp(): void;
  /** «Отменить» of a sign-in waited for or not finished. */
  onCancel(id: string): void;
  onOpenLogin(id: string): void;
  onTokenOpen(id: string, open: boolean): void;
  onToken(id: string, token: string): void;
  onDisconnect(id: string): void;
  /** Opens a page of the service in the browser (where to make or revoke a token). */
  onOpenUrl(url: string): void;
  /** Copies a device flow's code (LINK-107): whether it worked. */
  onCopyCode(code: string): Promise<boolean>;
}

const KNOWN = ["github", "linear"] as const;
const known = (id: string): (typeof KNOWN)[number] | null => (KNOWN as readonly string[]).includes(id) ? (id as (typeof KNOWN)[number]) : null;

export function ConnectorsView(p: ConnectorsViewProps) {
  const { t } = useTranslation();
  return (
    <SettingsPage title={t("settings.sections.connectors")} subtitle={t("settingsConnectors.subtitle")}>
      <SettingsBlock>
        {!p.loaded ? (
          <p className={m.emptyRow}>{t("settingsConnectors.loading")}</p>
        ) : (
          <div className={c.list} data-stroke="line" data-edge="bottom" role="list" aria-label={t("settings.sections.connectors")}>
            {p.cards.map((card) => (
              <Card key={card.info.id} card={card} {...p} />
            ))}
          </div>
        )}
      </SettingsBlock>
    </SettingsPage>
  );
}

type Dot = "online" | "off" | "unknown" | "ring" | "error";
const DOTS: Record<ConnectorPhase, Dot> = {
  idle: "ring",
  waiting: "unknown",
  connecting: "unknown",
  connected: "online",
  unfinished: "off",
  reconnect: "off",
  error: "error",
};

function Card({ card, ...p }: ConnectorsViewProps & { card: ConnectorCard }) {
  const { t } = useTranslation();
  const { info, phase, busy, login } = card;
  const id = info.id;
  const service = known(id);
  const oauth = info.oauth.available;
  // A token-only connector asks for its token right on the card until it is connected.
  const tokenAlways = !oauth && (phase === "idle" || phase === "unfinished");
  const tokenShown = tokenAlways || (!!card.tokenOpen && phase !== "waiting");
  const retry = () => (oauth ? p.onConnect(id) : p.onTokenOpen(id, true));

  const device = phase === "waiting" ? login?.device : undefined;
  let stateText = device ? t("connectorDevice.waiting") : t(`settingsConnectors.state.${phase === "idle" ? "not_connected" : phase}`);
  if (phase === "connected") {
    const parts = [stateText];
    if (info.toolCount !== undefined) parts.push(t("settingsConnectors.state.tools", { count: info.toolCount }));
    if (info.signedInWith) parts.push(t(info.signedInWith === "oauth" ? "settingsConnectors.state.viaOauth" : "settingsConnectors.state.viaToken"));
    stateText = parts.join(" · ");
  }
  const warn = phase === "unfinished" || phase === "reconnect" || phase === "error";

  const head =
    phase === "idle" && oauth ? (
      <Button size="xs" variant="primary" className={c.addFound} disabled={busy === "connect"} onClick={() => p.onConnect(id)}>
        {t("settingsConnectors.actions.connect")}
      </Button>
    ) : phase === "waiting" ? (
      <Button size="xs" className={c.addFound} disabled={busy === "cancel"} onClick={() => p.onCancel(id)}>
        {t(login?.fresh ? "settingsConnectors.actions.cancel" : "settingsConnectors.actions.stopWaiting")}
      </Button>
    ) : phase === "unfinished" ? (
      <span className={s.buttons}>
        {oauth && (
          <Button size="xs" variant="primary" className={c.addFound} disabled={busy === "connect"} onClick={retry}>
            {t("settingsConnectors.actions.retry")}
          </Button>
        )}
        <Button size="xs" className={c.addFound} disabled={busy === "cancel"} onClick={() => p.onCancel(id)}>
          {t("settingsConnectors.actions.cancel")}
        </Button>
      </span>
    ) : phase === "reconnect" ? (
      <Button size="xs" variant="primary" className={c.addFound} disabled={busy === "connect"} onClick={retry}>
        {t("settingsConnectors.actions.reconnect")}
      </Button>
    ) : phase === "error" && info.error?.code !== "connector_name_taken" ? (
      <Button size="xs" className={c.addFound} disabled={busy === "connect"} onClick={card.credentials ? () => p.onRestart(id) : retry}>
        {t("settingsConnectors.actions.retry")}
      </Button>
    ) : null;

  // The state's own error: a 401 says no more than «нужно переподключить» / «вход не завершён».
  const stateError = info.error && info.error.code !== "mcp_unauthorized" && (phase === "error" || phase === "reconnect" || phase === "unfinished") ? info.error : null;
  // A sign-in this window cancelled itself is no news.
  const loginError = login?.status === "failed" && login.error?.code !== "mcp_oauth_cancelled" ? (login.error ?? { code: "mcp_oauth_failed" }) : null;
  // A device flow's own ends (LINK-107): the code ended, or access was refused on the service's page.
  const deviceEnd = login?.device && (loginError?.code === "mcp_oauth_timeout" || loginError?.code === "mcp_oauth_denied") ? loginError.code : null;

  const links: { key: string; label: string; onClick(): void; quiet?: boolean; disabled?: boolean }[] = [];
  if (oauth && !tokenShown && (phase === "idle" || phase === "unfinished" || phase === "reconnect" || phase === "error"))
    links.push({ key: "token", label: t("settingsConnectors.actions.useToken"), onClick: () => p.onTokenOpen(id, true) });
  if (phase === "connected" && info.signedInWith === "token" && !tokenShown)
    links.push({ key: "replace", label: t("settingsConnectors.actions.replaceToken"), onClick: () => p.onTokenOpen(id, true) });
  // The user's own server holds the connector's name: nothing of the connector's to disconnect, the fix is in «MCP».
  const nameTaken = info.error?.code === "connector_name_taken";
  if (nameTaken) links.push({ key: "mcp", label: t("settingsConnectors.actions.openMcp"), onClick: p.onOpenMcp });
  else if (phase === "connected" || phase === "connecting" || phase === "reconnect" || phase === "error")
    links.push({ key: "disconnect", label: t("settingsConnectors.actions.disconnect"), onClick: () => p.onDisconnect(id), quiet: true, disabled: busy === "disconnect" });

  return (
    <section className={c.server} data-stroke="line" data-edge="top" role="listitem" aria-label={info.name}>
      <div className={c.head}>
        <Icon icon={Cable} size={14} className={c.chevron} />
        <span className={`${c.dot} ${m.dot}`} data-dot={DOTS[phase]} />
        <span className={c.name}>{info.name}</span>
        <span className={s.about}>{service ? t(`settingsConnectors.about.${service}`) : ""}</span>
        <span className={c.state} data-warn={warn || undefined}>
          {stateText}
        </span>
        {head}
      </div>
      {device && <DeviceBlock name={info.name} device={device} onOpen={() => p.onOpenLogin(id)} onCopy={p.onCopyCode} />}
      {phase === "waiting" && !device && (
        <p className={`${c.hint} ${m.loginLine}`} role="status">
          <span>{t("settingsConnectors.waitingHint", { name: info.name })}</span>
          <button type="button" className={c.link} onClick={() => p.onOpenLogin(id)}>
            {t("settingsConnectors.actions.openAgain")}
          </button>
        </p>
      )}
      {phase === "unfinished" && oauth && <p className={c.hint}>{t(login?.device ? "connectorDevice.unfinishedHint" : "settingsConnectors.unfinishedHint", { name: info.name })}</p>}
      {phase === "reconnect" && <p className={c.hint}>{t("settingsConnectors.reconnectHint", { name: info.name })}</p>}
      {!oauth && phase !== "connected" && <p className={c.hint}>{t("settingsConnectors.oauthUnavailable", { name: info.name })}</p>}
      {info.hasToken && <p className={c.hint}>{t("settingsConnectors.tokenSet")}</p>}
      {tokenShown && (
        <TokenForm
          info={info}
          busy={busy === "token"}
          onSubmit={(token) => p.onToken(id, token)}
          onCancel={tokenAlways ? undefined : () => p.onTokenOpen(id, false)}
          onOpenUrl={p.onOpenUrl}
        />
      )}
      {links.length > 0 && (
        <div className={`${c.footer} ${s.footer}`}>
          {links.map((l) => (
            <button key={l.key} type="button" className={l.quiet ? c.link2 : c.link} disabled={l.disabled} onClick={l.onClick}>
              {l.label}
            </button>
          ))}
        </div>
      )}
      {stateError && (
        <div className={m.stateError}>
          <p className={c.errorCollapsed}>{connectorErrorText(t, stateError, info.name)}</p>
          {stateError.detail && (
            <p className={m.detail} title={stateError.detail}>
              {stateError.detail}
            </p>
          )}
        </div>
      )}
      {loginError && (
        <p className={c.errorCollapsed} role="alert">
          {deviceEnd ? t(`connectorDevice.errors.${deviceEnd}`, { name: info.name }) : connectorErrorText(t, loginError, info.name)}
        </p>
      )}
      {card.error && (
        <p className={c.errorCollapsed} role="alert">
          {connectorErrorText(t, card.error, info.name)}
        </p>
      )}
    </section>
  );
}

/**
 * A device flow under way (LINK-107): the code, copied and its page opened when it came (LINK-108), with the buttons
 * that do both again (the settings' regular and main buttons, the code's box as tall as they are) and until when
 * it is good.
 */
function DeviceBlock({ name, device, onOpen, onCopy }: { name: string; device: DeviceCode; onOpen(): void; onCopy(code: string): Promise<boolean> }) {
  const { t, i18n } = useTranslation();
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const until = new Date(device.expiresAt).toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit" });
  return (
    <div className={s.device} role="group">
      <p className={s.deviceHint}>{t(device.copied ? "connectorDevice.hint" : "connectorDevice.hintNotCopied", { name })}</p>
      <div className={s.deviceLine}>
        <output className={s.deviceCode} data-stroke="line-strong" aria-label={t("connectorDevice.codeLabel", { name })}>
          {device.userCode}
        </output>
        <Button size="sm" onClick={() => void onCopy(device.userCode).then(setCopied)}>
          {t(copied ? "connectorDevice.copied" : "connectorDevice.copy")}
        </Button>
        <Button size="sm" variant="primary" onClick={onOpen}>
          {t("connectorDevice.open", { name })}
        </Button>
      </div>
      <p className={s.tokenHint} role="status">
        {copied === false ? t("connectorDevice.copyFailed") : t("connectorDevice.expires", { time: until })}
      </p>
    </div>
  );
}

function TokenForm({ info, busy, onSubmit, onCancel, onOpenUrl }: { info: ConnectorInfo; busy: boolean; onSubmit(token: string): void; onCancel?(): void; onOpenUrl(url: string): void }) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const service = known(info.id);
  const fieldId = `connector-token-${info.id}`;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !value.trim()) return;
    onSubmit(value);
    // The token is not kept in the window: once sent, the field is empty again.
    setValue("");
  };
  return (
    <form className={s.token} onSubmit={submit}>
      <label className={s.tokenLabel} htmlFor={fieldId}>
        {t("settingsConnectors.token.label", { name: info.name })}
      </label>
      <div className={s.tokenLine}>
        <SettingsInput
          id={fieldId}
          type="password"
          mono
          width={320}
          value={value}
          placeholder={t("settingsConnectors.token.placeholder")}
          onChange={(e) => setValue(e.target.value)}
        />
        <Button size="sm" variant="primary" type="submit" disabled={busy || !value.trim()}>
          {t(busy ? "settingsConnectors.token.saving" : "settingsConnectors.token.save")}
        </Button>
        {onCancel && (
          <Button size="sm" onClick={onCancel}>
            {t("settingsConnectors.token.cancel")}
          </Button>
        )}
      </div>
      <p className={s.tokenHint}>
        {t(`settingsConnectors.token.help.${service ?? "other"}`)}.{" "}
        <button type="button" className={c.link} onClick={() => onOpenUrl(info.tokenDocs)}>
          {t("settingsConnectors.token.create")}
        </button>
      </p>
      <p className={s.tokenHint}>{t("settingsConnectors.token.stored")}</p>
    </form>
  );
}

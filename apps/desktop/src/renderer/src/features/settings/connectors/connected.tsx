// «Коннекторы» wired to the daemon client (LINK-105). The catalog with its states is the client's `connectors`
// (every change comes as a broadcast); a sign-in started here is followed in `mcp.logins` by its id, as in «MCP».
// Pages open with `window.open` (http and https only), which the main process hands to the system browser.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, supportsMcpProjects, type ClientError, type ConnectorInfo } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useSessions } from "@code-gremlin/client/react";
import { Button, Dialog } from "@/ui";
import { isWebUrl, pickProjectFolder, projectChoices } from "../mcp/connected";
import { settingsActions } from "../settingsStore";
import { connectorErrorText } from "./errors";
import { ConnectorsView, type ConnectorBusy, type ConnectorCard } from "./ConnectorsView";
import { connectorPhase, hasCredentials, oauthSignedIn } from "./phase";
import { resetConnectorsUi, setStart, useConnectorLogins, useStarts } from "./starts";
import c from "../connections/Connections.module.css";
import s from "./Connectors.module.css";

export { resetConnectorsUi } from "./starts";

const toError = (err: unknown): ClientError => (err instanceof CommandError ? err.error : { code: "internal", detail: String(err) });

function openPage(url: string): boolean {
  if (!isWebUrl(url)) return false;
  window.open(url, "_blank");
  return true;
}

/** Copies a device flow's code (LINK-107): whether the system took it. */
function copyCode(code: string): Promise<boolean> {
  try {
    return navigator.clipboard ? navigator.clipboard.writeText(code).then(() => true, () => false) : Promise.resolve(false);
  } catch {
    return Promise.resolve(false);
  }
}

export function ConnectedConnectors() {
  const client = useDaemonClient();
  const connectors = useDaemonState((x) => x.connectors);
  const servers = useDaemonState((x) => x.mcp.servers);
  const starts = useStarts((x) => x.starts);
  const logins = useConnectorLogins();
  const connected = useConnection().status === "connected";
  const sessions = useSessions();
  const choices = useMemo(() => projectChoices(sessions), [sessions]);
  // A daemon before protocol 44 cannot limit a server (MCP-181): no «Доступ».
  const access = useDaemonState((x) => supportsMcpProjects(x.protocol));

  // The tool counts of idle connected connectors come after a list (the daemon starts them then).
  useEffect(() => {
    if (connected) client.listConnectors().catch(() => {});
  }, [client, connected]);
  // A reconnect forgets the logins (the client's state starts again): an attempt here is no longer waited for.
  useEffect(() => {
    if (!connected) resetConnectorsUi();
  }, [connected]);

  const [busy, setBusy] = useState<Record<string, ConnectorBusy>>({});
  const [errors, setErrors] = useState<Record<string, ClientError>>({});
  const [tokenOpen, setTokenOpen] = useState<Record<string, boolean>>({});
  const put = <T,>(set: (f: (x: Record<string, T>) => Record<string, T>) => void, id: string, v: T | null) =>
    set((x) => {
      const next = { ...x };
      if (v === null) delete next[id];
      else next[id] = v;
      return next;
    });
  const run = async (id: string, b: ConnectorBusy, action: () => Promise<unknown>): Promise<boolean> => {
    put(setErrors, id, null);
    put(setBusy, id, b);
    try {
      await action();
      return true;
    } catch (err) {
      put(setErrors, id, toError(err));
      return false;
    } finally {
      put(setBusy, id, null);
    }
  };

  const loginOf = (id: string) => logins[id] ?? null;

  const connect = (id: string) =>
    void run(id, "connect", async () => {
      // A first sign-in, or the retry of one that did not finish: «Отменить» removes what it made.
      const before = connectors.list.find((x) => x.id === id);
      const fresh = before?.status === "not_connected" || !!loginOf(id)?.fresh;
      // The last attempt stays until this one started: a failure here keeps «Вход не завершён» and its «Отменить».
      put(setTokenOpen, id, null);
      const r = await client.connectConnector(id);
      if (!isWebUrl(r.url)) throw new CommandError("connectors.connect", { code: "mcp_login_url_invalid" });
      // A device flow (LINK-107, LINK-108): the code is copied while the window still has the focus (the page in the
      // browser takes it), then its page opens as a browser sign-in does; the card's buttons do both again.
      if (r.device) {
        const copied = await copyCode(r.device.userCode);
        setStart(id, { loginId: r.loginId, url: r.url, fresh, device: { ...r.device, copied } });
        openPage(r.device.verificationUri);
        return;
      }
      setStart(id, { loginId: r.loginId, url: r.url, fresh });
      openPage(r.url);
    });

  /** «Повторить» of a connector that failed with its credentials in place: the server starts again with them. */
  const restart = (id: string) =>
    void run(id, "connect", async () => {
      await client.restartMcpServer(id);
      await client.listConnectors();
    });

  /**
   * Both cancel the sign-in in flight by its id (LINK-106): its page in the browser no longer signs in. «Отменить»
   * of a first sign-in also takes the connector back to «не подключён»; «Не ждать» of a reconnect leaves it as it
   * was (its credentials stay).
   */
  const cancel = (info: ConnectorInfo) => {
    const fresh = !!loginOf(info.id)?.fresh;
    const loginId = starts[info.id]?.loginId;
    setStart(info.id, null);
    // Sent first: the daemon answers it at once, before the disconnect below runs.
    if (loginId) void client.cancelMcpLogin(loginId).catch(() => {});
    if (!fresh || hasCredentials(info, servers)) return;
    void run(info.id, "cancel", () => client.disconnectConnector(info.id));
  };

  const saveToken = (id: string, token: string) =>
    void run(id, "token", async () => {
      await client.setConnectorToken(id, token);
      setStart(id, null);
      put(setTokenOpen, id, null);
    });

  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<ClientError | null>(null);
  const disconnectTarget = disconnecting ? connectors.list.find((x) => x.id === disconnecting) : undefined;
  const disconnect = () => {
    const target = disconnectTarget;
    if (!target || dialogBusy) return;
    setDialogBusy(true);
    setDialogError(null);
    client.disconnectConnector(target.id).then(
      () => {
        setDialogBusy(false);
        setDisconnecting(null);
        setStart(target.id, null);
        put(setTokenOpen, target.id, null);
        put(setErrors, target.id, null);
      },
      (err) => {
        setDialogBusy(false);
        setDialogError(toError(err));
      },
    );
  };

  const cards: ConnectorCard[] = connectors.list.map((info) => {
    const login = loginOf(info.id);
    return {
      info,
      phase: connectorPhase(info, servers, login),
      login,
      busy: busy[info.id] ?? null,
      error: errors[info.id] ?? null,
      tokenOpen: !!tokenOpen[info.id],
      credentials: hasCredentials(info, servers),
    };
  });

  return (
    <>
      <ConnectorsView
        loaded={connectors.loaded}
        cards={cards}
        onConnect={connect}
        onRestart={restart}
        onOpenMcp={() => settingsActions.select("mcp")}
        onCancel={(id) => {
          const info = connectors.list.find((x) => x.id === id);
          if (info) cancel(info);
        }}
        onOpenLogin={(id) => {
          const start = starts[id];
          if (start) openPage(start.url);
        }}
        onTokenOpen={(id, open) => put(setTokenOpen, id, open ? true : null)}
        onToken={saveToken}
        onDisconnect={(id) => {
          setDialogError(null);
          setDialogBusy(false);
          setDisconnecting(id);
        }}
        onOpenUrl={(url) => void openPage(url)}
        onCopyCode={copyCode}
        projectChoices={choices}
        onPickFolder={pickProjectFolder}
        // MCP-181: who gets the connector's server; the daemon's broadcast of the catalog shows the change.
        onAccess={
          access
            ? async (id, projects) => {
                let saved: string[] | null = null;
                const ok = await run(id, "access", async () => {
                  saved = (await client.updateMcpServer(id, { projects })).projects ?? null;
                });
                return ok ? saved : false;
              }
            : undefined
        }
      />
      {disconnectTarget && (
        <DisconnectDialog
          info={disconnectTarget}
          oauth={oauthSignedIn(disconnectTarget, servers) || disconnectTarget.signedInWith === "oauth"}
          busy={dialogBusy}
          error={dialogError}
          onConfirm={disconnect}
          onClose={() => setDisconnecting(null)}
        />
      )}
    </>
  );
}

/** Where a GitHub user revokes the access of an OAuth App (LINK-107). */
const GITHUB_APPS_PAGE = "https://github.com/settings/applications";

function DisconnectDialog({ info, oauth, busy, error, onConfirm, onClose }: { info: ConnectorInfo; oauth: boolean; busy: boolean; error: ClientError | null; onConfirm(): void; onClose(): void }) {
  const { t } = useTranslation();
  const token = info.hasToken;
  // A device flow grant (LINK-107, GitHub) cannot be revoked without the app's secret: the user does it on GitHub.
  const device = !token && oauth && info.signIn === "device";
  return (
    <Dialog
      title={t("settingsConnectors.disconnectDialog.title", { name: info.name })}
      description={t(token ? "settingsConnectors.disconnectDialog.token" : device ? "connectorDevice.disconnect" : oauth ? "settingsConnectors.disconnectDialog.oauth" : "settingsConnectors.disconnectDialog.plain", { name: info.name })}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{t("settingsConnectors.disconnectDialog.cancel")}</Button>
          {/* Not `disabled` while busy: the focus stays in the dialog, so esc still closes it. */}
          <Button variant="danger" aria-disabled={busy || undefined} onClick={() => !busy && onConfirm()}>
            {t("settingsConnectors.disconnectDialog.confirm")}
          </Button>
        </>
      }
    >
      {token && (
        <p className={s.revoke}>
          <button type="button" className={c.link} onClick={() => void openPage(info.tokenDocs)}>
            {t("settingsConnectors.disconnectDialog.revoke", { name: info.name })}
          </button>
        </p>
      )}
      {device && (
        <p className={s.revoke}>
          <button type="button" className={c.link} onClick={() => void openPage(GITHUB_APPS_PAGE)}>
            {t("connectorDevice.revoke", { name: info.name })}
          </button>
        </p>
      )}
      {error && (
        <p className={c.error} role="alert">
          {connectorErrorText(t, error, info.name)}
        </p>
      )}
    </Dialog>
  );
}

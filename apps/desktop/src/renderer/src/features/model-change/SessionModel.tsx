// The model of an open session or chip in the row under its composer (POLISH-085): «● model connection ⌄»
// opens the same model menu as the new session form; a pick changes the session's model (`setModel`), from its
// next turn while one is under way (the button then shows the coming model with a hint). A daemon older than
// protocol 6 only shows the model, as before. The model server block (GUI-015) opens the menu too.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, supportsSetModel, type ClientError, type SessionModelRef } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useSession } from "@code-gremlin/client/react";
import cs from "@/features/composer/Composer.module.css";
import { useModelCatalog } from "@/features/composer/catalog";
import { ModelButton } from "@/features/composer/controls";
import { catalogDotState } from "@/features/composer/ModelDot";
import { ModelMenu } from "@/features/composer/ModelMenu";
import { useDismiss } from "@/features/composer/models";
import { rediscover } from "@/features/composer/NewSessionChat";
import { settingsActions } from "@/features/settings/settingsStore";
import { setModelChangeError, setModelChanging, useModelChange } from "./store";
import { modelChangeErrorText } from "./text";

const same = (a: SessionModelRef, b: SessionModelRef) => a.connectionId === b.connectionId && a.modelId === b.modelId;

/** Whether the daemon changes the model of an open session (protocol 6) and the link is up. */
export function useCanChangeModel(): boolean {
  const connected = useConnection().status === "connected";
  const supported = useDaemonState((st) => supportsSetModel(st.protocol));
  return connected && supported;
}

/** The model button of the session's composer row and its menu (an overlay of the composer column). */
export function useSessionModel(sessionId: string): { button: React.ReactNode; menu: React.ReactNode } {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const session = useSession(sessionId);
  const catalog = useModelCatalog();
  const canChange = useCanChangeModel();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, menuRef, close, toggleRef);

  // Another session, or the daemon cannot change it any more (an older one after a reconnect): closed.
  useEffect(() => {
    if (!canChange) setOpen(false);
  }, [canChange]);
  useEffect(() => setOpen(false), [sessionId]);
  // A model server switched on since the last look shows at once (CONN-134).
  useEffect(() => {
    if (open) client.recheckServers();
  }, [client, open]);

  // «Сменить модель» of the model server block (GUI-015): a request made while this session is open.
  const request = useModelChange((x) => x.openRequests.get(sessionId) ?? 0);
  const seen = useRef(request);
  useEffect(() => {
    if (request === seen.current) return;
    seen.current = request;
    if (!canChange) return;
    setModelChangeError(sessionId, null);
    setOpen(true);
  }, [request, canChange, sessionId]);

  if (!session) return { button: null, menu: null };
  const shown = session.pendingModel ?? session.model;
  const conn = catalog.connection(shown.connectionId);

  const pick = (ref: SessionModelRef) => {
    setOpen(false);
    toggleRef.current?.focus();
    // The same model again: a load of it that failed tries again (CONN-120); loaded or loading, nothing happens.
    if (same(ref, shown)) {
      client.autoloadModel(ref);
      return;
    }
    setModelChangeError(sessionId, null);
    const connection = catalog.connection(ref.connectionId).name;
    setModelChanging(sessionId, true);
    client
      .setModel(sessionId, ref)
      .catch((e: unknown) => {
        const error: ClientError = e instanceof CommandError ? e.error : { code: "internal", detail: String(e) };
        setModelChangeError(sessionId, { error, connection });
      })
      .finally(() => setModelChanging(sessionId, false));
  };

  const button = (
    <ModelButton
      ref={toggleRef}
      model={shown.modelId}
      connection={conn.name}
      online={conn.online}
      dot={catalogDotState(catalog, shown)}
      open={open}
      title={session.pendingModel ? t("modelChange.pending", { model: session.pendingModel.modelId }) : undefined}
      onClick={
        canChange
          ? () => {
              if (!open) setModelChangeError(sessionId, null);
              setOpen((o) => !o);
            }
          : undefined
      }
    />
  );
  const menu = open ? (
    <div ref={menuRef}>
      <ModelMenu
        className={cs.menuAbove}
        placement="above"
        groups={catalog.groups}
        selected={shown}
        onSelect={pick}
        onRediscover={() => rediscover(client, catalog)}
        onAddConnection={() => {
          setOpen(false);
          settingsActions.open("connections");
        }}
        onSetupServer={(server) => {
          setOpen(false);
          settingsActions.openNewConnection(server);
        }}
        onClose={() => {
          setOpen(false);
          toggleRef.current?.focus();
        }}
      />
    </div>
  ) : null;
  return { button, menu };
}

/** Why the latest change of the session's model failed: a line under its composer. */
export function ModelChangeErrorLine({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const r = useModelChange((x) => x.errors.get(sessionId));
  if (!r) return null;
  return (
    <div className={cs.error} role="alert">
      {modelChangeErrorText(t, r.error, r.connection)}
    </div>
  );
}

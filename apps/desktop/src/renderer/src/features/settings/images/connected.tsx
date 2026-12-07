// «Картинки» wired (IMG-203): the settings and the servers from the client's state (`state.imageGen`, live: a start or
// stop from another window or by the agent shows at once), asked again when the section opens, on each link and on
// «Обновить»; «Запустить» / «Остановить» through `imageServers.start` / `.stop`, the folder through `imageGen.settings`.
import { useEffect, useRef, useState } from "react";
import { CommandError, supportsImageServers, type ClientError } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { ImagesView, type ImagesBusy } from "./ImagesView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

export function ConnectedImages() {
  const client = useDaemonClient();
  const protocol = useDaemonState((s) => s.protocol);
  const settings = useDaemonState((s) => s.imageGen.settings);
  const servers = useDaemonState((s) => s.imageGen.servers);
  const linked = useDaemonState((s) => s.connection.status === "connected");
  const unsupported = protocol !== null && !supportsImageServers(protocol);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<ImagesBusy>({});
  const [failures, setFailures] = useState<Record<string, ClientError>>({});
  const [error, setError] = useState<ClientError | null>(null);
  const [savingFolder, setSavingFolder] = useState(false);

  const refresh = () => {
    setRefreshing(true);
    client
      .imageServers()
      .then(() => setError(null))
      .catch((e: unknown) => setError(asError(e)))
      .finally(() => setRefreshing(false));
  };
  useEffect(() => {
    if (!linked || protocol === null || unsupported) return;
    client.imageGenSettings().catch(() => {});
    refresh();
    // `client` is stable for the section's life.
  }, [linked, protocol, unsupported]);

  // The last action asked for each install: an earlier one ending later (a start the user stopped meanwhile) changes
  // neither the busy mark nor the error (codex round 2).
  const last = useRef<Record<string, number>>({});
  const seq = useRef(0);
  const act = (id: string, what: "start" | "stop") => {
    const n = ++seq.current;
    last.current[id] = n;
    setBusy((b) => ({ ...b, [id]: what }));
    setFailures(({ [id]: _, ...rest }) => rest);
    (what === "start" ? client.startImageServer(id) : client.stopImageServer(id))
      .catch((e: unknown) => {
        if (last.current[id] === n) setFailures((f) => ({ ...f, [id]: asError(e) }));
      })
      .finally(() => {
        if (last.current[id] === n) setBusy(({ [id]: _, ...rest }) => rest);
      });
  };

  return (
    <ImagesView
      unsupported={unsupported}
      settings={settings}
      servers={servers}
      refreshing={refreshing}
      busy={busy}
      failures={failures}
      error={error}
      savingFolder={savingFolder}
      onRefresh={refresh}
      onStart={(id) => act(id, "start")}
      onStop={(id) => act(id, "stop")}
      onDraft={() => setError(null)}
      onSaveFolder={async (path) => {
        setSavingFolder(true);
        setError(null);
        try {
          await client.imageGenSettings({
            comfyuiPath: path === "" ? null : path,
          });
          // Another folder: other installs.
          refresh();
          return true;
        } catch (e) {
          setError(asError(e));
          return false;
        } finally {
          setSavingFolder(false);
        }
      }}
    />
  );
}

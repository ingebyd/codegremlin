// «Web» wired (WEB-136): the settings from the client's state (`state.web`, live: a change from another window shows
// at once), changes through `web.settings`, «Проверить» through `web.test`. A check's answer shows only while the
// address it checked is still the one in the field.
import { useEffect, useRef, useState } from "react";
import { CommandError, supportsWeb, type ClientError, type WebSettings } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { BrowserDataBlock } from "@/features/browser/BrowserData";
import { WebView, type WebBusy, type WebCheck } from "./WebView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

export function ConnectedWeb() {
  const client = useDaemonClient();
  const protocol = useDaemonState((s) => s.protocol);
  const settings = useDaemonState((s) => s.web.settings);
  const unsupported = protocol !== null && !supportsWeb(protocol);
  const linked = useDaemonState((s) => s.connection.status === "connected");
  // `init` carries the settings; asked again when the section opens (and on each link) in case it did not.
  useEffect(() => {
    if (linked && protocol !== null && !unsupported) client.webSettings().catch(() => {});
    // `client` is stable for the section's life.
  }, [linked, protocol, unsupported]);
  const [busy, setBusy] = useState<WebBusy | null>(null);
  const [check, setCheck] = useState<WebCheck | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  // Bumped when the field or the settings change: a check started before then does not show.
  const seq = useRef(0);
  const drop = () => {
    seq.current++;
    setCheck(null);
    setError(null);
  };
  // The saved address changed (here or in another window): a check of the old one no longer applies, even one still
  // on its way.
  const savedUrl = settings?.searxngUrl ?? null;
  const lastUrl = useRef(savedUrl);
  useEffect(() => {
    if (lastUrl.current === savedUrl) return;
    lastUrl.current = savedUrl;
    seq.current++;
    setCheck(null);
  }, [savedUrl]);
  const change = async (changes: Partial<WebSettings>): Promise<boolean> => {
    drop();
    try {
      await client.webSettings(changes);
      return true;
    } catch (e) {
      setError(asError(e));
      return false;
    }
  };
  return (
    <WebView
      unsupported={unsupported}
      settings={settings}
      busy={busy}
      check={check}
      error={error}
      onEnabled={(enabled) => void change({ enabled })}
      onSaveUrl={async (url) => {
        setBusy("save");
        try {
          return await change({ searxngUrl: url === "" ? null : url });
        } finally {
          setBusy(null);
        }
      }}
      onCheck={(url) => {
        drop();
        const n = seq.current;
        setBusy("test");
        client
          .testWeb(url)
          .then(
            (result) => n === seq.current && setCheck({ ...result, ...(url !== undefined ? { draft: true } : {}) }),
            (e: unknown) => n === seq.current && setCheck({ ok: false, error: asError(e) }),
          )
          .finally(() => setBusy((b) => (b === "test" ? null : b)));
      }}
      onDraft={drop}
      extra={<BrowserDataBlock />}
    />
  );
}

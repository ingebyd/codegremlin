// «Сжатие контекста» wired (COMPACT-060): the settings and whether there is a key from the client's state
// (live: a change from another window shows at once), changes through `compaction.settings` and the
// `openrouter.key.*` commands. The key's value goes to the daemon and is never kept here.
import { useEffect, useRef, useState } from "react";
import { CommandError, type ClientError, type CompactionSettings, type OpenRouterKeyTest } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { CompactionView, type KeyBusy } from "./CompactionView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

type Field = keyof CompactionSettings;

export function ConnectedCompaction() {
  const client = useDaemonClient();
  const settings = useDaemonState((s) => s.compaction.settings);
  const compaction = useDaemonState((s) => s.compaction);
  const hasKey = compaction.openRouterKey;
  const [settingsError, setSettingsError] = useState<ClientError | null>(null);
  const [keyBusy, setKeyBusy] = useState<KeyBusy | null>(null);
  const [keyTest, setKeyTest] = useState<(OpenRouterKeyTest & { draft?: boolean }) | null>(null);
  const [keyError, setKeyError] = useState<ClientError | null>(null);
  // Values sent and not answered yet: a change is compared with them, not only with what the daemon confirmed
  // (Jev then summary picked quickly must end on summary).
  const wanted = useRef<{ [F in Field]?: { value: CompactionSettings[F]; seq: number } }>({});
  const seq = useRef(0);
  // A check's answer shows only while the key it checked is still the one on screen.
  const testSeq = useRef(0);
  const dropTest = () => {
    testSeq.current++;
    setKeyTest(null);
  };
  // The key changed in the daemon (here or in another window, a replacement too): a check of the old one
  // no longer applies. The client has no event for it; an `openRouterKey` broadcast is the only change of
  // `compaction` that keeps its settings and failures as they were.
  const last = useRef(compaction);
  useEffect(() => {
    const prev = last.current;
    last.current = compaction;
    if (prev === compaction) return;
    if (prev.openRouterKey !== compaction.openRouterKey || (prev.settings === compaction.settings && prev.failed === compaction.failed)) dropTest();
  }, [compaction]);

  const change = <F extends Field>(field: F, value: CompactionSettings[F]) => {
    const current = wanted.current[field]?.value ?? settings?.[field];
    if (value === current) {
      if (field === "threshold") setSettingsError(null);
      return;
    }
    const n = ++seq.current;
    wanted.current[field] = { value, seq: n } as (typeof wanted.current)[F];
    setSettingsError(null);
    client
      .compactionSettings({ [field]: value })
      .catch((e: unknown) => setSettingsError(asError(e)))
      .finally(() => {
        if (wanted.current[field]?.seq === n) delete wanted.current[field];
      });
  };

  const keyCommand = async <T,>(busy: KeyBusy, action: () => Promise<T>): Promise<T | undefined> => {
    setKeyBusy(busy);
    setKeyError(null);
    dropTest();
    try {
      return await action();
    } catch (e) {
      setKeyError(asError(e));
      return undefined;
    } finally {
      setKeyBusy(null);
    }
  };

  return (
    <CompactionView
      settings={settings}
      hasKey={hasKey}
      settingsError={settingsError}
      keyBusy={keyBusy}
      keyTest={keyTest}
      keyError={keyError}
      onMethod={(method) => change("method", method)}
      onThreshold={(value) => {
        if (value === null) setSettingsError({ code: "compaction_settings_invalid", params: { field: "threshold" } });
        else change("threshold", value);
      }}
      onSaveKey={async (key) => (await keyCommand("save", () => client.setOpenRouterKey(key))) !== undefined}
      onTestKey={(key) => {
        const answer = keyCommand("test", () => client.testOpenRouterKey(key));
        // keyCommand has dropped the last check by now: this one's number.
        const n = testSeq.current;
        void answer.then((result) => {
          if (result && n === testSeq.current) setKeyTest({ ...result, draft: key !== undefined });
        });
      }}
      onDeleteKey={() => void keyCommand("delete", () => client.deleteOpenRouterKey())}
      onKeyDraft={() => {
        dropTest();
        setKeyError(null);
      }}
    />
  );
}

// «Правила Авто» wired (CONN-040): the rules from the client's `permissionRules` (live: «Всегда» on a card
// shows here at once), changes through the `permissions.*` commands.
import { useState } from "react";
import { CommandError, type ClientError } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { homeDir, tildePath } from "@/features/composer/models";
import { DEFAULTS_BLOCK_ID } from "../defaults/DefaultsView";
import { settingsActions } from "../settingsStore";
import { AutoRulesView, type AutoList } from "./AutoRulesView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

export function ConnectedAutoRules() {
  const client = useDaemonClient();
  const rules = useDaemonState((s) => s.permissionRules);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [addErrors, setAddErrors] = useState<Partial<Record<AutoList, ClientError>>>({});
  const [resetErrors, setResetErrors] = useState<Partial<Record<AutoList, ClientError>>>({});
  const [error, setError] = useState<ClientError | null>(null);
  const home = homeDir();

  const run = async (key: string, action: () => Promise<unknown>, onError: (e: ClientError) => void): Promise<boolean> => {
    setBusy((b) => new Set(b).add(key));
    try {
      await action();
      return true;
    } catch (e) {
      onError(asError(e));
      return false;
    } finally {
      setBusy((b) => {
        const next = new Set(b);
        next.delete(key);
        return next;
      });
    }
  };

  return (
    <AutoRulesView
      rules={rules}
      busy={busy}
      addErrors={addErrors}
      resetErrors={resetErrors}
      error={error}
      tilde={(path) => tildePath(path, home)}
      onAdd={(list, pattern) => {
        setAddErrors((x) => ({ ...x, [list]: undefined }));
        return run(`${list}:+`, () => client.addAutoRule(list, pattern), (e) => setAddErrors((x) => ({ ...x, [list]: e })));
      }}
      onRemove={(list, pattern) => {
        setError(null);
        void run(`${list}:${pattern}`, () => client.removeAutoRule(list, pattern), setError);
      }}
      onReset={
        rules?.auto.defaults
          ? (list) => {
              setResetErrors((x) => ({ ...x, [list]: undefined }));
              return run(`${list}:reset`, () => client.resetAutoRules(list), (e) => setResetErrors((x) => ({ ...x, [list]: e })));
            }
          : undefined
      }
      onRemoveProjectRule={(project, ruleId) => {
        setError(null);
        void run(`${project}\n${ruleId}`, () => client.removeProjectRule(project, ruleId), setError);
      }}
      onOpenDefaults={() => {
        settingsActions.select("connections");
        // After «Подключения» has rendered: its defaults block at the top of the card.
        requestAnimationFrame(() => document.getElementById(DEFAULTS_BLOCK_ID)?.scrollIntoView?.({ block: "start" }));
      }}
    />
  );
}

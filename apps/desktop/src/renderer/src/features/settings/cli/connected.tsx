// «Командная строка» wired (CLI-237): the state from main (`window.agent.cliCommand`), asked when the section opens and
// after each install or remove. Without the preload API (a plain browser, an older preload) the section is off as in a
// dev run.
import { useEffect, useRef, useState } from "react";
import type { CliCommandResult, CliCommandState } from "../../../../../shared/api";
import { CliView } from "./CliView";

type Failure = Extract<CliCommandResult, { ok: false }>;

export function ConnectedCli() {
  const api = window.agent?.cliCommand;
  const [state, setState] = useState<CliCommandState | null>(api ? null : { state: "disabled", reason: "dev" });
  const [busy, setBusy] = useState<"install" | "remove" | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  const alive = useRef(true);

  const refresh = () => {
    if (!api) return Promise.resolve();
    return api
      .state()
      .then((s) => alive.current && setState(s))
      .catch((e: unknown) => alive.current && setError({ ok: false, code: "write_failed", detail: String(e) }));
  };
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, []);

  const act = (what: "install" | "remove") => {
    if (!api) return;
    setBusy(what);
    setError(null);
    (what === "install" ? api.install() : api.remove())
      .then((r) => {
        if (alive.current && !r.ok) setError(r);
      })
      .catch((e: unknown) => alive.current && setError({ ok: false, code: what === "install" ? "write_failed" : "remove_failed", detail: String(e) }))
      .then(refresh)
      .finally(() => alive.current && setBusy(null));
  };

  return <CliView state={state} busy={busy} error={error} onInstall={() => act("install")} onRemove={() => act("remove")} />;
}

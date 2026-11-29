// «По умолчанию для новых сессий» wired: the choice in the window's prefs, the mode in the daemon. The
// models offered are every connection's that answers now (CONN-040: the new session form takes a default
// on any connection and starts the session there).
import { useState } from "react";
import { CommandError, type ClientError } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { useModelCatalog } from "@/features/composer/catalog";
import { DefaultsView, type ModelChoice } from "./DefaultsView";
import { defaultsActions, useDefaultsStore } from "./defaultsStore";

export function ConnectedDefaults() {
  const client = useDaemonClient();
  const catalog = useModelCatalog();
  const [modeError, setModeError] = useState<ClientError | null>(null);
  const mode = useDaemonState((s) => s.permissionRules?.defaultMode ?? null);
  const { model, chipModel } = useDefaultsStore();
  const choices: ModelChoice[] = catalog.entries
    .filter((e) => e.online && e.models.length > 0)
    .map((e) => ({ connectionId: e.id, connectionName: e.name, models: e.models.map((m) => m.id) }));
  return (
    <DefaultsView
      choices={choices}
      model={model ?? null}
      chipModel={chipModel ?? null}
      mode={mode}
      connectionName={(id) => catalog.connection(id).name}
      onModel={(r) => defaultsActions.set("model", r)}
      onChipModel={(r) => defaultsActions.set("chipModel", r)}
      modeError={modeError}
      onMode={(m) => {
        setModeError(null);
        client.setDefaultPermissionMode(m).catch((err) => setModeError(err instanceof CommandError ? err.error : { code: "internal" }));
      }}
    />
  );
}

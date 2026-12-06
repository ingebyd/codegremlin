// «Группы с начала сессии» wired (TOOL-173): the settings from the client's state (`state.toolGroups`, live: a change
// from another window shows at once), changes through `toolGroups.settings`. Nothing with a daemon that has no tool
// groups (before protocol 39: the settings stay null).
import { useRef, useState } from "react";
import { CommandError, type ClientError, type ToolGroupName } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { toolGroupsOf } from "@/features/tool-groups/groups";
import { ToolGroupsView } from "./ToolGroupsView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

export function ConnectedToolGroups() {
  const client = useDaemonClient();
  const settings = useDaemonState((s) => s.toolGroups.settings);
  const protocol = useDaemonState((s) => s.protocol);
  const [error, setError] = useState<ClientError | null>(null);
  // The list sent and not answered yet: a second switch before the answer builds on it, not on the daemon's last one.
  const wanted = useRef<{ groups: ToolGroupName[]; seq: number } | null>(null);
  const seq = useRef(0);
  const [, rerender] = useState(0);
  if (!settings) return null;
  const startGroups = wanted.current?.groups ?? settings.startGroups;
  return (
    <ToolGroupsView
      startGroups={startGroups}
      groups={toolGroupsOf(protocol)}
      error={error}
      onChange={(groups) => {
        const n = ++seq.current;
        wanted.current = { groups, seq: n };
        setError(null);
        rerender((x) => x + 1);
        client
          .toolGroupsSettings({ startGroups: groups })
          .catch((e: unknown) => {
            if (seq.current === n) setError(asError(e));
          })
          .finally(() => {
            if (wanted.current?.seq === n) {
              wanted.current = null;
              rerender((x) => x + 1);
            }
          });
      }}
    />
  );
}

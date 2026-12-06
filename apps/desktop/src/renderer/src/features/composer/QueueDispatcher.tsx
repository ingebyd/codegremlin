// Sends queued messages (queue.ts) as follow-ups: one each time a session finishes a turn. Mounted
// once under the DaemonProvider, so a queue keeps going while another session is open. A stopped or
// failed turn sends nothing: the bar stays and the user decides (the daemon also drops its own
// queue on abort).
import { useEffect, useRef } from "react";
import type { SessionStatus } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useSessions } from "@code-gremlin/client/react";
import { useModelChange } from "@/features/model-change/store";
import { useRoleChange } from "@/features/roles/SessionRole";
import { useCommentsStore } from "@/features/html-preview/comments/model";
import { useQueueStore } from "./queue";
import { sendPrompt } from "./send";

export function QueueDispatcher() {
  const client = useDaemonClient();
  const sessions = useSessions();
  const connected = useConnection().status === "connected";
  // A model change on its way (POLISH-085): the queued message waits for the daemon's answer.
  const changing = useModelChange((x) => x.changing);
  // And a role change (ROLE-187).
  const roleChanging = useRoleChange((x) => x.changing);
  const last = useRef(new Map<string, SessionStatus>());
  /** Sessions whose finished turn owes a queued message that could not be sent yet (no connection). */
  const owed = useRef(new Set<string>());

  useEffect(() => {
    const seen = last.current;
    const next = new Map<string, SessionStatus>();
    for (const s of sessions) {
      next.set(s.id, s.status);
      const was = seen.get(s.id);
      if (s.status !== "done") {
        owed.current.delete(s.id);
        continue;
      }
      if (was !== undefined && was !== "done") owed.current.add(s.id);
      if (!connected || changing.has(s.id) || roleChanging.has(s.id) || !owed.current.has(s.id)) continue;
      const first = useQueueStore.getState().queues[s.id]?.[0];
      // Taken off the queue only once it left; a send without a connection is retried on reconnect.
      if (!first) owed.current.delete(s.id);
      else if (sendPrompt(client, s.id, first.text, first.images)) {
        useQueueStore.getState().shift(s.id);
        owed.current.delete(s.id);
      }
    }
    // Until a client is connected its list is not the daemon's word: a new client (the daemon came
    // back on another port, GUI-015) has no sessions before `init`. The statuses seen before and what
    // is owed wait for it, so a turn that finished meanwhile still sends its queued message.
    if (!connected) for (const [id, status] of seen) if (!next.has(id)) next.set(id, status);
    for (const id of owed.current) if (!next.has(id)) owed.current.delete(id);
    // A deleted session takes its queue with it. Only a connected client's list says so: a new client
    // (the daemon restarted on another port, GUI-015) has no sessions until its `init`.
    if (connected) for (const id of Object.keys(useQueueStore.getState().queues)) if (!next.has(id)) useQueueStore.getState().clear(id);
    // Its queued preview comments too (DES-149).
    if (connected) useCommentsStore.getState().prune((id) => next.has(id));
    last.current = next;
  }, [sessions, connected, client, changing, roleChanging]);

  return null;
}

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
import { answerStillOpen, answerTakenBack, useOpenSummaries, useSummaryAnswers } from "@/features/turn-summary/answers";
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
  // Turn summary answers sent from the queue (POLISH-221), of every session: the queue sends them in the background
  // too, so the link dropping clears their marks here, not only in the open transcript (REL-224). An answer that never
  // reached the daemon would hold its buttons otherwise.
  // A queued turn summary answer goes only to its own question (REL-224): re-checked when the shown summaries change.
  const openSummaries = useOpenSummaries((x) => x.open);
  // And when the queue changes (codex round 2): a held answer taken out lets the message behind it go.
  const queues = useQueueStore((x) => x.queues);
  const anySent = useSummaryAnswers((x) => Object.keys(x.sent).length > 0);
  useEffect(() => {
    if (!connected && anySent) useSummaryAnswers.getState().clearAll();
  }, [connected, anySent]);

  // An answer sent from the queue and then taken back as a waiting message (REL-242), by any client: its question is open
  // again. Every removal is looked at as it comes, also one of a session that is not shown.
  useEffect(() => {
    let seen = client.getState().waitingRemoval?.seq ?? 0;
    return client.subscribe(() => {
      const st = client.getState();
      const removal = st.waitingRemoval;
      if (!removal || removal.seq <= seen) return;
      seen = removal.seq;
      const { sent, clear } = useSummaryAnswers.getState();
      const answer = Object.hasOwn(sent, removal.sessionId) ? sent[removal.sessionId] : undefined;
      if (answer && answerTakenBack(st, removal.sessionId, answer)) clear(removal.sessionId);
    });
  }, [client]);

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
      // An answer to a summary that is not the open one of a shown transcript waits in the queue, visible (REL-224): the
      // turn may have asked another question, and the model would take the option for an answer to that one.
      else if (first.answers !== undefined && !answerStillOpen(s.id, first.answers)) continue;
      else if (sendPrompt(client, s.id, first.text, first.images, { onSent: first.onSent })) {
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
  }, [sessions, connected, client, changing, roleChanging, openSummaries, queues]);

  return null;
}

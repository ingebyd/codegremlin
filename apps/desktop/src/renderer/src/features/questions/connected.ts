// The open session's question card, connected to the daemon client (CHAT-097).
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, type ClientError, type QuestionAnswer } from "@code-gremlin/client";
import { useDaemonClient, useSession } from "@code-gremlin/client/react";
import type { QuestionActions } from "./QuestionCard";
import { questionErrorText } from "./text";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

/**
 * Answers of the open session's pending question: one at a time (the card waits while it is on its way); a
 * failure shows in the card. Null while nothing is pending.
 */
export function useQuestionActions(sessionId: string): QuestionActions | null {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const session = useSession(sessionId);
  const requestId = session?.status === "waiting" ? session.questionRequest?.id : undefined;
  const [sending, setSending] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ requestId: string; error: ClientError } | null>(null);
  const onAnswer = useCallback(
    (answer: QuestionAnswer) => {
      if (!requestId || sending === requestId) return;
      setSending(requestId);
      setFailed(null);
      client.questionReply(sessionId, requestId, answer).then(
        () => setSending((cur) => (cur === requestId ? null : cur)),
        (e: unknown) => {
          setSending((cur) => (cur === requestId ? null : cur));
          setFailed({ requestId, error: asError(e) });
        },
      );
    },
    [client, sessionId, requestId, sending],
  );
  const error = failed && failed.requestId === requestId ? questionErrorText(t, failed.error) : undefined;
  return useMemo(
    () => (requestId ? { requestId, onAnswer, busy: sending === requestId, ...(error ? { error } : {}) } : null),
    [requestId, onAnswer, sending, error],
  );
}

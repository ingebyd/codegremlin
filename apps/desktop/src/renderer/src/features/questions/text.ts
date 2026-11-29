// Texts of the question card (CHAT-097) that depend on data: the sidebar recap and failed answers.
import type { TFunction } from "i18next";
import type { ClientError, QuestionRequest } from "@code-gremlin/client";

/**
 * Recap of a session waiting for the answer to a question, in the sidebar: «Ждёт ответа: <question>», for a chip's
 * question to its parent (TALK-121) «Ждёт родителя: <question>».
 */
export function questionRecap(t: TFunction, request: Pick<QuestionRequest, "question" | "to">): string {
  return t(request.to === "parent" ? "talkQuestion.recap" : "question.recap", { question: request.question.replace(/\s+/g, " ").trim() });
}

/** Why an answer did not reach the daemon. */
export function questionErrorText(t: TFunction, error: ClientError): string {
  switch (error.code) {
    case "question_request_gone":
      return t("question.errors.gone");
    case "invalid_answer":
      return t("question.errors.invalid");
    case "not_connected":
    case "connection_lost":
      return t("question.errors.notConnected");
    case "unsupported_by_daemon":
      return t("question.errors.unsupported");
    default:
      return t("question.errors.failed", { code: error.code });
  }
}

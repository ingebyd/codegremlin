// Texts of a model change (POLISH-085): the transcript bar and why a change failed (codes from the daemon).
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";

/** Codes with a text of their own; others get the generic one with the code. */
const KNOWN = [
  "unknown_connection",
  "api_key_required",
  "keychain_failed",
  "unknown_model",
  "model_not_found",
  "save_failed",
  "unknown_session",
  "shutting_down",
  "not_connected",
  "connection_lost",
] as const;
type Known = (typeof KNOWN)[number];
const isKnown = (code: string): code is Known => (KNOWN as readonly string[]).includes(code);

export function modelChangeErrorText(t: TFunction, error: ClientError, connection: string): string {
  const code = error.code;
  const modelId = typeof error.params?.modelId === "string" ? error.params.modelId : "";
  if (isKnown(code)) return t(`modelChange.error.${code}`, { connection, modelId });
  return t("modelChange.error.other", { code });
}

// Text of an error in «Сжатие контекста» (SPEC 8.1: codes from the daemon, words from the dictionaries).
// The key's codes read as Jev's reasons; keychain, config write and the link go to the connections' text.
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";
import { jevReasonText, sentence } from "@/features/compaction/reasons";
import { errorText } from "../connections/errors";

export function compactionSettingsErrorText(t: TFunction, error: ClientError): string {
  if (error.code === "compaction_settings_invalid") {
    return t(error.params?.field === "method" ? "settingsCompaction.errors.method" : "settingsCompaction.errors.threshold");
  }
  if (error.code.startsWith("openrouter_") || error.code.startsWith("jev_")) return sentence(jevReasonText(t, error));
  return errorText(t, error);
}

// Text of a rules command's error (SPEC 8.1: codes from the daemon, words from the dictionaries).
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";
import { errorText } from "../connections/errors";

export function rulesErrorText(t: TFunction, error: ClientError): string {
  const params = (error.params ?? {}) as Record<string, unknown>;
  switch (error.code) {
    case "invalid_rule":
      return t("settingsAutoRules.errors.invalidRule", { pattern: String(params.pattern ?? "") });
    case "unknown_rule":
      return t("settingsAutoRules.errors.unknownRule");
    default:
      return errorText(t, error);
  }
}

// Text of a profile command's error (SPEC 8.1: codes from the daemon, words from the dictionaries).
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";
import { errorText } from "../connections/errors";

const FIELDS = ["contextWindow", "maxTokens", "temperature", "repeatPenalty", "reasoning", "editMode", "format", "cacheRetention"] as const;

/** The name of a profile field for an error («Размышления»), or the compat flag itself. */
function fieldLabel(t: TFunction, field: string): string {
  if ((FIELDS as readonly string[]).includes(field)) return t(`settingsProfiles.fields.${field as (typeof FIELDS)[number]}`);
  return field.startsWith("compat.") ? field.slice("compat.".length) : field;
}

export function profileErrorText(t: TFunction, error: ClientError): string {
  const params = (error.params ?? {}) as Record<string, unknown>;
  switch (error.code) {
    case "profile_invalid": {
      if (typeof params.conflict === "string") return t("settingsProfiles.errors.conflict", { field: fieldLabel(t, params.conflict) });
      if (params.max !== undefined) return t("settingsProfiles.errors.max", { max: String(params.max) });
      if (params.kind === "local") return t("settingsProfiles.errors.localCache");
      if (params.field === "format") return t("settingsProfiles.errors.format");
      return t("settingsProfiles.errors.invalid", { field: fieldLabel(t, String(params.field ?? "")) });
    }
    case "unknown_model":
      return t("settingsProfiles.errors.unknownModel", { modelId: String(params.modelId ?? "") });
    default:
      return errorText(t, error);
  }
}

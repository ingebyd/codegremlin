// Why Jev did not help (`CompactionInfo.fallback.error`) or why an OpenRouter key check failed, by the
// daemon's code (COMPACT-060; codes in docs: compact-058-api). A phrase that reads after «Jev не помог: »;
// the settings show it as a sentence (`sentence`).
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";

const SIMPLE = [
  "openrouter_no_key",
  "openrouter_key_invalid",
  "openrouter_unreachable",
  "openrouter_invalid_answer",
  "jev_history_too_long",
  "internal",
] as const;

/** HTTP statuses of `openrouter_error` with words of their own. */
const STATUSES = [402, 404, 429];

export function jevReasonText(t: TFunction, error: Pick<ClientError, "code" | "params">): string {
  const params = (error.params ?? {}) as Record<string, unknown>;
  const code = error.code as string;
  if ((SIMPLE as readonly string[]).includes(code)) return t(`jevReason.${code as (typeof SIMPLE)[number]}`);
  switch (code) {
    case "openrouter_unauthorized":
      return t("jevReason.openrouter_unauthorized", { status: String(params.status ?? "") });
    case "openrouter_error": {
      const status = Number(params.status);
      if (STATUSES.includes(status)) return t(`jevReason.openrouter_error_${status as 402 | 404 | 429}`);
      return t("jevReason.openrouter_error", { status: String(params.status ?? "") });
    }
    case "jev_low_gain": {
      // Which case it is comes from `reason` (COMPACT-062), not from the percentage: `no_calls` (no older tool
      // call to judge), `window` (Jev compacted, but the view still does not fit the window), `low` (under 25%).
      if (params.reason === "no_calls") return t("jevReason.jev_low_gain_no_calls");
      if (params.reason === "window") return t("jevReason.jev_low_gain_window");
      const reduction = Number(params.reduction);
      // A record saved by a daemon before `reason`: there 25% or more could only mean the window case.
      if (params.reason === undefined && reduction >= 25) return t("jevReason.jev_low_gain_window");
      if (!Number.isFinite(reduction) || reduction <= 0) return t("jevReason.jev_low_gain_none");
      return t("jevReason.jev_low_gain", { reduction });
    }
    case "compaction_failed": {
      const reason = typeof params.reason === "string" ? params.reason : "";
      return t(`compaction.reason.${reason}`, { defaultValue: "" }) || t("compaction.reason.other", { reason: reason || code });
    }
    default:
      return t("jevReason.other", { code });
  }
}

/** The phrase as a sentence: its first letter capitalised. */
export function sentence(text: string): string {
  return text ? text[0]!.toLocaleUpperCase() + text.slice(1) : text;
}

/** The code shown next to the text: `compaction_failed` by its reason, `openrouter_error` with its status. */
export function jevReasonCode(error: Pick<ClientError, "code" | "params">): string {
  const params = (error.params ?? {}) as Record<string, unknown>;
  if (error.code === "compaction_failed" && typeof params.reason === "string") return params.reason;
  if ((error.code === "openrouter_error" || error.code === "openrouter_unauthorized") && params.status !== undefined) return `${error.code} ${String(params.status)}`;
  return error.code;
}

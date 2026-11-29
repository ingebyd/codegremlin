// The line under a finished turn's last reply (POLISH-083): «4,2 с · 38 т/с» and the tooltip's lines. Pure, so
// the view, the stand and the tests share it.
import type { TFunction } from "i18next";
import type { TurnStats } from "@code-gremlin/client";
import type { Formatters } from "@/i18n/format";

/**
 * Tokens per second of the turn: output tokens over the generation time (first token to end, summed over its
 * requests). Null when there was no generation time to divide by (a server that sent the whole reply at once).
 */
export function tokensPerSecond(stats: TurnStats): number | null {
  return stats.generationMs > 0 ? stats.outputTokens / (stats.generationMs / 1000) : null;
}

/** A span of time: under 10 s with a tenth («4,2 с»), under a minute in whole seconds, then «2 мин 5 с». */
export function formatDuration(ms: number, t: TFunction, f: Formatters): string {
  const tenths = Math.round(Math.max(0, ms) / 100);
  if (tenths < 100) return t("turnStats.seconds", { value: f.number(tenths / 10, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
  const whole = Math.round(ms / 1000);
  if (whole < 60) return t("turnStats.seconds", { value: f.number(whole) });
  return t("turnStats.minutes", { minutes: f.number(Math.floor(whole / 60)), seconds: f.number(whole % 60) });
}

/** Tokens per second: a tenth below 10 («3,4»), whole above. */
export function formatSpeed(tps: number, f: Formatters): string {
  return tps < 9.95 ? f.number(tps, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : f.number(Math.round(tps));
}

/** The line and the tooltip's lines. «≈» before the speed when the token count is an estimate. */
export function turnStatsText(stats: TurnStats, t: TFunction, f: Formatters): { line: string; details: string[] } {
  const tps = tokensPerSecond(stats);
  const parts = [formatDuration(stats.durationMs, t, f)];
  if (tps !== null) parts.push(t(stats.estimated ? "turnStats.estimatedSpeed" : "turnStats.speed", { value: formatSpeed(tps, f) }));
  const count = f.number(Math.round(stats.outputTokens));
  return {
    line: parts.join(" · "),
    details: [
      t(stats.estimated ? "turnStats.outputTokensEstimated" : "turnStats.outputTokens", { count }),
      t("turnStats.firstToken", { time: formatDuration(stats.firstTokenMs, t, f) }),
      t("turnStats.requests", { count: f.number(stats.requests) }),
    ],
  };
}

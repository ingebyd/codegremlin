// The end-of-turn summary tool of a session (CHAT-100, DESIGN-SPEC 5.5 element 02): turn_summary. The model calls it
// at the end of a turn where it did work: what changed, what it did not verify, and a decision for the user only when
// the next move is theirs. The summary lives in the call's result (`ChatMessage.summary`), so it stays with its turn
// and survives a restart; the session's sidebar recap is taken from `changed` (sessions.ts).
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { TurnSummary } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const TURN_SUMMARY_TOOL = "turn_summary";
/** Longest `changed` and `unverified`, in characters: two or three sentences, not a report. */
export const MAX_SUMMARY_TEXT = 1000;
/** Longest decision question, in characters: one short sentence. */
export const MAX_DECISION_QUESTION = 200;
/** Longest option, in characters: a button of a few words. */
export const MAX_DECISION_OPTION = 40;
/** At most this many options: one to three buttons. */
export const MAX_DECISION_OPTIONS = 3;

const params = Type.Object({
  changed: Type.String({ description: "What is now true or changed after this turn, one to three short sentences" }),
  unverified: Type.Optional(Type.String({ description: "What you did not check or could not verify, if anything" })),
  decision: Type.Optional(
    Type.Object(
      {
        question: Type.String({ description: "One short question the user must answer to go on" }),
        options: Type.Array(Type.String({ description: "An answer, a few words, as the user would say it" }), {
          minItems: 1,
          maxItems: MAX_DECISION_OPTIONS,
          description: `1-${MAX_DECISION_OPTIONS} answers, your recommendation first`,
        }),
      },
      { description: "Only when the next move is the user's call (an approval, a choice); omit otherwise" },
    ),
  ),
});

/** Collapses whitespace runs to one space (a button and a question are one line). */
const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();

/** A text field as the daemon keeps it: trimmed, inner newlines kept (a summary may be two short paragraphs). */
function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * Checks the arguments beyond the schema: `changed` not blank, texts within their limits, a decision with a
 * question and 1-3 distinct options. A blank `unverified` is the same as none. Throws an error the model reads (as
 * the tool's error result).
 */
export function checkSummary(args: { changed: unknown; unverified?: unknown; decision?: unknown }): TurnSummary {
  const changed = text(args.changed);
  if (!changed) throw new Error("turn_summary: `changed` must not be empty");
  if (changed.length > MAX_SUMMARY_TEXT) throw new Error(`turn_summary: \`changed\` is longer than ${MAX_SUMMARY_TEXT} characters`);
  const summary: TurnSummary = { changed };
  const unverified = text(args.unverified);
  if (unverified.length > MAX_SUMMARY_TEXT) throw new Error(`turn_summary: \`unverified\` is longer than ${MAX_SUMMARY_TEXT} characters`);
  if (unverified) summary.unverified = unverified;
  if (args.decision !== undefined && args.decision !== null) {
    const d = typeof args.decision === "object" ? (args.decision as Record<string, unknown>) : {};
    const question = typeof d.question === "string" ? oneLine(d.question) : "";
    if (!question) throw new Error("turn_summary: `decision.question` must not be empty");
    if (question.length > MAX_DECISION_QUESTION) throw new Error(`turn_summary: \`decision.question\` is longer than ${MAX_DECISION_QUESTION} characters`);
    if (!Array.isArray(d.options)) throw new Error(`turn_summary: \`decision.options\` must be a list of 1-${MAX_DECISION_OPTIONS} answers`);
    const n = d.options.length;
    if (n < 1 || n > MAX_DECISION_OPTIONS) throw new Error(`turn_summary: give 1-${MAX_DECISION_OPTIONS} options, got ${n}`);
    const options = d.options.map((raw, i) => {
      const o = typeof raw === "string" ? oneLine(raw) : "";
      if (!o) throw new Error(`turn_summary: option ${i + 1} is empty`);
      if (o.length > MAX_DECISION_OPTION) throw new Error(`turn_summary: option ${i + 1} is longer than ${MAX_DECISION_OPTION} characters`);
      return o;
    });
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new Error("turn_summary: options must differ");
    summary.decision = { question, options };
  }
  return summary;
}

/** The `turn_summary` tool. It keeps nothing itself: the summary is the call's result. */
export function createTurnSummaryTool(): AgentTool<typeof params, { summary: TurnSummary }> {
  return {
    name: TURN_SUMMARY_TOOL,
    label: "Turn summary",
    description:
      "End a turn where you did work with a short summary for the user: what changed, and what you did not verify. " +
      "Add `decision` (a question and 1-3 short answers) only when the next move is the user's call; their pick " +
      "arrives as their next message. Call it once, last, then stop.",
    parameters: params,
    executionMode: "sequential",
    async execute(_toolCallId, args, signal) {
      throwIfAborted(signal);
      const summary = checkSummary(args);
      return textResult(
        summary.decision ? "Summary shown to the user with the question. Stop here and wait for their answer." : "Summary shown to the user. End your turn now.",
        { summary },
      );
    },
  };
}

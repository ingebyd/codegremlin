// The question tool of a chip (TALK-121, SPEC 5.3): ask_parent. The chip's turn waits for the answer of its
// parent session (its `message_task`) or of the user in the chip's question card.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { QuestionAnswer } from "../protocol.ts";
import { MAX_OPTIONS, MIN_OPTIONS, type QuestionInput } from "./ask.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const ASK_PARENT_TOOL = "ask_parent";
/** Questions to the parent in one turn of a chip. */
export const MAX_PARENT_QUESTIONS = 5;

/** Who answered a question to the parent: the parent's model (`message_task`) or the user in the chip's card. */
export type ParentAnswerBy = "parent" | "user";

/** What the tool needs from the session manager. */
export interface ParentQuestionHost {
  /**
   * Puts the question to chip `sessionId`'s parent and waits for the answer; the chip is `waiting` meanwhile.
   * Rejects when the turn is stopped (`signal`), the chip or its parent deleted, the daemon shut down, or the
   * turn already asked `MAX_PARENT_QUESTIONS` questions.
   */
  askParent(sessionId: string, toolCallId: string, input: QuestionInput, signal?: AbortSignal): Promise<{ answer: QuestionAnswer; by: ParentAnswerBy }>;
}

const params = Type.Object({
  question: Type.String({ description: "The question, short and self-contained: the parent does not see your work" }),
  options: Type.Optional(
    Type.Array(Type.String(), {
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      description: "Optional 2-4 distinct answers to pick from, each a few words. The parent can always answer in its own words",
    }),
  ),
});

/** Checks the arguments beyond the schema. Throws an error the model reads (as the tool's error result). */
export function checkParentQuestion(args: { question: unknown; options?: unknown }): QuestionInput {
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) throw new Error("ask_parent: `question` must not be empty");
  if (args.options === undefined || args.options === null) return { question, options: [] };
  if (!Array.isArray(args.options)) throw new Error("ask_parent: `options` must be a list of 2-4 strings");
  const options = args.options.map((o) => (typeof o === "string" ? o.trim() : ""));
  if (options.length === 0) return { question, options: [] };
  if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
    throw new Error(`ask_parent: give ${MIN_OPTIONS}-${MAX_OPTIONS} options or none, got ${options.length}`);
  }
  if (options.some((o) => !o)) throw new Error("ask_parent: every option must be a non-empty string");
  if (new Set(options).size !== options.length) throw new Error("ask_parent: options must differ from each other");
  return { question, options };
}

/** What the chip's model reads back. */
export function parentAnswerText(input: QuestionInput, answer: QuestionAnswer, by: ParentAnswerBy): string {
  const who = by === "parent" ? "The parent session answered" : "The user answered in your question card";
  if ("option" in answer) return `${who} with option ${answer.option}: ${input.options[answer.option - 1]}`;
  return `${who}: ${answer.text}`;
}

/** The `ask_parent` tool bound to chip `sessionId`. */
export function createAskParentTool(
  host: ParentQuestionHost,
  sessionId: string,
): AgentTool<typeof params, { answer: QuestionAnswer; asked: QuestionInput & { to: "parent" }; by: ParentAnswerBy }> {
  return {
    name: ASK_PARENT_TOOL,
    label: "Ask parent",
    description:
      "Ask your parent session a question and wait for its answer (your turn is blocked until then). Use it only " +
      "when you cannot go on without a decision you cannot make from the brief or the code; otherwise decide " +
      `yourself and say so in your summary. At most ${MAX_PARENT_QUESTIONS} questions per turn.`,
    parameters: params,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      throwIfAborted(signal);
      const input = checkParentQuestion(args);
      const { answer, by } = await host.askParent(sessionId, toolCallId, input, signal);
      return textResult(parentAnswerText(input, answer, by), { answer, asked: { ...input, to: "parent" }, by });
    },
  };
}

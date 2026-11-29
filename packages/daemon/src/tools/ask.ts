// The question tool of a session (CHAT-097, DESIGN-SPEC 5.4): ask_user.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { QuestionAnswer } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const ASK_USER_TOOL = "ask_user";
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;

/** A question as the session manager takes it: checked and trimmed (`checkQuestion`). */
export interface QuestionInput {
  question: string;
  options: string[];
  /** 1-based. */
  recommended?: number;
}

/** What the question tool needs from the session manager. */
export interface QuestionHost {
  /**
   * Puts the question to the user and waits for the answer; the session is `waiting` meanwhile. Rejects when
   * the turn is stopped (`signal`), the session deleted or the daemon shut down.
   */
  askUser(sessionId: string, toolCallId: string, input: QuestionInput, signal?: AbortSignal): Promise<QuestionAnswer>;
}

const params = Type.Object({
  question: Type.String({ description: "The question, short and self-contained" }),
  options: Type.Array(Type.String(), {
    minItems: MIN_OPTIONS,
    maxItems: MAX_OPTIONS,
    description: "2-4 distinct answers the user picks from, each a few words. The user can also type their own answer",
  }),
  recommended: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_OPTIONS, description: "1-based number of the option you recommend" })),
});

/**
 * Checks the arguments beyond the schema: a question and options that are not blank, distinct options, a
 * recommendation within them. Throws an error the model reads (as the tool's error result).
 */
export function checkQuestion(args: { question: unknown; options: unknown; recommended?: unknown }): QuestionInput {
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) throw new Error("ask_user: `question` must not be empty");
  if (!Array.isArray(args.options)) throw new Error("ask_user: `options` must be a list of 2-4 strings");
  const options = args.options.map((o) => (typeof o === "string" ? o.trim() : ""));
  if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
    throw new Error(`ask_user: give ${MIN_OPTIONS}-${MAX_OPTIONS} options, got ${options.length}`);
  }
  if (options.some((o) => !o)) throw new Error("ask_user: every option must be a non-empty string");
  if (new Set(options).size !== options.length) throw new Error("ask_user: options must differ from each other");
  const input: QuestionInput = { question, options };
  if (args.recommended !== undefined && args.recommended !== null) {
    const r = args.recommended;
    if (typeof r !== "number" || !Number.isInteger(r) || r < 1 || r > options.length) {
      throw new Error(`ask_user: \`recommended\` must be an option number from 1 to ${options.length}`);
    }
    input.recommended = r;
  }
  return input;
}

/** What the model reads back: the chosen option with its text, or the user's own words. */
export function answerText(input: QuestionInput, answer: QuestionAnswer): string {
  if ("option" in answer) return `The user chose option ${answer.option}: ${input.options[answer.option - 1]}`;
  return `The user answered in their own words: ${answer.text}`;
}

/** The `ask_user` tool bound to session `sessionId`. */
export function createAskTool(host: QuestionHost, sessionId: string): AgentTool<typeof params, { answer: QuestionAnswer; asked: QuestionInput }> {
  return {
    name: ASK_USER_TOOL,
    label: "Ask user",
    description:
      "Ask the user a question with 2-4 options and wait for the answer. Use it only when the decision is the user's " +
      "(a choice of approach, scope or trade-off you cannot settle from the task or the code), not to confirm routine steps.",
    parameters: params,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      throwIfAborted(signal);
      const input = checkQuestion(args);
      const answer = await host.askUser(sessionId, toolCallId, input, signal);
      return textResult(answerText(input, answer), { answer, asked: input });
    },
  };
}

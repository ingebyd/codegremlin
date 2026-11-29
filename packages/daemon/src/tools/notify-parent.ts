// The progress note tool of a chip (TALK-122, SPEC 5.3): notify_parent. The note does not wake the parent and
// waits for no answer: the parent reads it at the start of its next turn (or with the next message it gets).
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { textResult, throwIfAborted } from "./common.ts";

export const NOTIFY_PARENT_TOOL = "notify_parent";
/** Notes to the parent in one turn of a chip. */
export const MAX_PARENT_NOTES = 5;
/** Characters of one note (after trimming). */
export const MAX_NOTE_LENGTH = 1000;

/** What the tool needs from the session manager. */
export interface ParentNoteHost {
  /**
   * Leaves note `text` (checked) for chip `sessionId`'s parent. Throws when the parent is gone, the chip is being
   * deleted, or the turn already left `MAX_PARENT_NOTES` notes.
   */
  noteToParent(sessionId: string, text: string): void;
}

const params = Type.Object({
  text: Type.String({ description: `The note, short and self-contained (at most ${MAX_NOTE_LENGTH} characters): the parent does not see your work` }),
});

/** Checks the note beyond the schema. Throws an error the model reads (as the tool's error result). */
export function checkNote(text: unknown): string {
  const note = typeof text === "string" ? text.trim() : "";
  if (!note) throw new Error("notify_parent: `text` must not be empty");
  if (note.length > MAX_NOTE_LENGTH) {
    throw new Error(`notify_parent: the note has ${note.length} characters, at most ${MAX_NOTE_LENGTH}. Make it shorter; details go in your summary.`);
  }
  return note;
}

/** The `notify_parent` tool bound to chip `sessionId`. */
export function createNotifyParentTool(host: ParentNoteHost, sessionId: string): AgentTool<typeof params, { text: string }> {
  return {
    name: NOTIFY_PARENT_TOOL,
    label: "Notify parent",
    description:
      "Leave your parent session a short progress note and go on working: it does not wait for an answer and does " +
      "not interrupt the parent, which reads it at the start of its next turn. Use it for news the parent should " +
      "know before your summary (the task is bigger than the brief says, a stage started or a plan changed), not for " +
      `routine steps. For a decision you need, use ask_parent. At most ${MAX_PARENT_NOTES} notes per turn.`,
    parameters: params,
    executionMode: "sequential",
    async execute(_toolCallId, args, signal) {
      throwIfAborted(signal);
      const text = checkNote(args.text);
      host.noteToParent(sessionId, text);
      return textResult("Noted for the parent: it reads the note at the start of its next turn. Go on with your work.", { text });
    },
  };
}

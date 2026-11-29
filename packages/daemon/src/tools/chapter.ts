// The chapter tool of a session (PANEL-092, DESIGN-SPEC 8.1 «Главы»): the model marks the start of a new stage
// of its work. The daemon keeps the chapters on the session (`SessionMeta.chapters`); the transcript draws no row
// for the call.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { Chapter } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const CHAPTER_TOOL = "chapter";
/** Longest title, in characters (code points): it is one line of the «Главы» block. */
export const MAX_CHAPTER_TITLE = 60;

/** What the chapter tool needs from the session manager. */
export interface ChapterHost {
  /** Adds a chapter to session `sessionId`, started by the call `toolCallId`; returns it. */
  addChapter(sessionId: string, toolCallId: string, title: string): Chapter;
}

const params = Type.Object({
  title: Type.String({ description: `Short name of the stage that starts now, a few words, at most ${MAX_CHAPTER_TITLE} characters` }),
});

/** The title as the daemon keeps it: trimmed, inner whitespace folded to one space. Throws an error the model reads. */
export function checkChapterTitle(title: unknown): string {
  const t = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (!t) throw new Error("chapter: `title` must not be empty");
  const length = [...t].length;
  if (length > MAX_CHAPTER_TITLE) throw new Error(`chapter: \`title\` is ${length} characters, keep it within ${MAX_CHAPTER_TITLE}`);
  return t;
}

/** The `chapter` tool bound to session `sessionId`. */
export function createChapterTool(host: ChapterHost, sessionId: string): AgentTool<typeof params, { chapter: Chapter }> {
  return {
    name: CHAPTER_TOOL,
    label: "Chapter",
    description:
      "Mark the start of a new stage of your work in this session (for example «Reading the code», «Writing the fix», " +
      "«Running the tests»). The user sees the chapters as a table of contents. Call it when the stage changes, not for every step.",
    parameters: params,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      throwIfAborted(signal);
      const chapter = host.addChapter(sessionId, toolCallId, checkChapterTitle(args.title));
      return textResult(`Chapter ${chapter.n} started: ${chapter.title}`, { chapter });
    },
  };
}

// The memory tools (MEM-128, SPEC «Память»): memory_read and memory_write over `owner.md` and `projects.md`. Every
// session has them (chat, code, chips), never asked about. A write's result carries `memory` (what was written) for
// the transcript's «Запомнил: …» line; the system prompt shows the change from the session's next turn.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { MEMORY_LIMITS, memoryFileOf, PROJECT_LINE_CHARS, type MemoryFile, type MemoryStore } from "../memory/store.ts";
import type { MemoryWrite } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const MEMORY_READ_TOOL = "memory_read";
export const MEMORY_WRITE_TOOL = "memory_write";
/** Longest `memory.text` of a write's result, characters: a line in the transcript, not the file. */
export const MAX_MEMORY_NOTE = 300;

const file = Type.Union([Type.Literal("owner"), Type.Literal("projects")], {
  description: "`owner`: about the user; `projects`: a line per project",
});

const readParams = Type.Object({ file });
const writeParams = Type.Object({
  file,
  content: Type.String({ description: "Lines to add, or the whole file for `replace`" }),
  mode: Type.Optional(
    Type.Union([Type.Literal("append"), Type.Literal("replace")], {
      description: "`append` (default) or `replace` (whole file; read it first)",
    }),
  ),
});
// A session in a project (MEM-129) may also replace its own line of `projects.md` with no read first.
const projectWriteParams = Type.Object({
  file,
  content: Type.String({ description: "Lines to add; the whole file for `replace`; this project's description for `project`" }),
  mode: Type.Optional(
    Type.Union([Type.Literal("append"), Type.Literal("replace"), Type.Literal("project")], {
      description: "`append` (default), `replace` (whole file; read it first) or `project` (this project's line in projects, no read needed)",
    }),
  ),
});

function fileOf(name: unknown) {
  const f = memoryFileOf(name);
  if (!f) throw new Error(`memory: \`file\` must be "owner" or "projects", got ${JSON.stringify(name)}`);
  return f;
}

/**
 * The revision of each file one session last saw (`memory_read`, or its own write): a `replace` of a file that changed
 * since (another session or the user wrote it) is refused, so those lines are not lost.
 */
export type MemorySeen = Map<MemoryFile, string>;

/** Both tools of a session, sharing what it has seen. `project`: the session's project folder, for mode `project`. */
export function createMemoryTools(store: MemoryStore, project?: string): [AgentTool<typeof readParams, { file: string }>, AgentTool<typeof writeParams, { memory: MemoryWrite }>] {
  const seen: MemorySeen = new Map();
  return [createMemoryReadTool(store, seen), createMemoryWriteTool(store, seen, project)];
}

export function createMemoryReadTool(store: MemoryStore, seen: MemorySeen = new Map()): AgentTool<typeof readParams, { file: string }> {
  return {
    name: MEMORY_READ_TOOL,
    label: "Read memory",
    description: "Read a memory file whole.",
    parameters: readParams,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const f = fileOf(args.file);
      const { text, revision } = store.readWithRevision(f);
      seen.set(f, revision);
      return textResult(text ? `${f}:\n\n${text}` : `${f} is empty.`, { file: f });
    },
  };
}

export function createMemoryWriteTool(store: MemoryStore, seen: MemorySeen = new Map(), project?: string): AgentTool<typeof writeParams, { memory: MemoryWrite }> {
  return {
    name: MEMORY_WRITE_TOOL,
    label: "Write memory",
    description:
      `Save to memory for later sessions. Limits: owner ${MEMORY_LIMITS["owner.md"]}, projects ${MEMORY_LIMITS["projects.md"]} characters` +
      (project ? `, this project's description ${PROJECT_LINE_CHARS}` : "") +
      ". Never secrets.",
    // The schema names mode `project` only where it works; the type stays the common one.
    parameters: (project ? projectWriteParams : writeParams) as typeof writeParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const f = fileOf(args.file);
      const asked = (args as { mode?: unknown }).mode;
      const mode = asked === "replace" ? "replace" : asked === "project" ? "project" : "append";
      const content = typeof args.content === "string" ? args.content : "";
      if (mode === "project") {
        if (!project) throw new Error(`memory_write: mode "project" needs a session in a project; use "append" or "replace"`);
        if (f !== "projects.md") throw new Error(`memory_write: mode "project" writes file "projects"`);
        const before = store.readWithRevision(f).revision;
        const after = store.setProjectLine(project, content).revision;
        if (seen.has(f) && seen.get(f) === before) seen.set(f, after);
      } else if (mode === "replace") {
        const now = store.readWithRevision(f).revision;
        // A file the session never read may be replaced only while it does not exist; one it read, only as it was.
        if (seen.has(f) ? seen.get(f) !== now : now !== "") {
          throw new Error(`memory_write: ${f} changed since you last read it (or you did not read it): memory_read it again, then replace`);
        }
        seen.set(f, store.write(f, content).revision);
      } else {
        const before = store.readWithRevision(f).revision;
        const after = store.append(f, content).revision;
        // Still what this session saw, plus its own lines: a later replace may go on.
        if (seen.has(f) && seen.get(f) === before) seen.set(f, after);
      }
      const note = content.replace(/\s+/g, " ").trim();
      const memory: MemoryWrite = { file: f, mode, text: note.length > MAX_MEMORY_NOTE ? `${note.slice(0, MAX_MEMORY_NOTE - 1)}…` : note };
      return textResult(`Saved to ${f}. It shows in your prompt from the next turn.`, { memory });
    },
  };
}

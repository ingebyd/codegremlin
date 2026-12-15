import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { lintAfterWrite } from "../html-lint.ts";
import type { HtmlLintSummary } from "../html-lint.ts";
import { platform } from "../platform/index.ts";
import { fileOp, fullPathsNote, statFile, textResult, toolPath, throwIfAborted, withFileLock, type ToolOptions } from "./common.ts";

const parameters = Type.Object({
  path: Type.String({ description: "File path" }),
  content: Type.String({ description: "Full file content" }),
});

export interface WriteDetails {
  path: string;
  bytes: number;
  /** A `.html` file with design findings (DES-143); absent when clean or not HTML. */
  lint?: HtmlLintSummary;
}

export function createWriteTool(opts: ToolOptions): AgentTool<typeof parameters, WriteDetails> {
  return {
    name: "write",
    label: "Write",
    description: `Create or overwrite a file with the given content. Creates parent folders.${fullPathsNote(opts)}`,
    parameters,
    // Keep writes ordered with edits of the same file in one batch.
    executionMode: "sequential",
    async execute(_id, { path, content }, signal) {
      throwIfAborted(signal);
      const abs = toolPath(opts, path);
      await withFileLock(abs, async () => {
        // The lock may have been held by another session while this run was stopped.
        throwIfAborted(signal);
        // A FIFO without a reader would block the write while holding the lock and the run slot.
        const info = await statFile(abs, path);
        if (info && !info.isFile()) throw new Error(`${path} is not a regular file`);
        await fileOp(path, () => mkdir(dirname(abs), { recursive: true }));
        throwIfAborted(signal);
        await fileOp(path, () => platform.writeFile(abs, content));
      }, signal);
      const bytes = Buffer.byteLength(content, "utf8");
      // Without `edit` (the `write` edit mode) the fix is another `write` of the whole file (DES-150).
      const lint = lintAfterWrite(path, content, opts.canEdit?.() === false ? "write (the whole file again)" : "edit");
      const details: WriteDetails = { path: abs, bytes };
      if (lint) details.lint = lint.summary;
      return textResult(`Wrote ${bytes} bytes to ${path}${lint ? `\n\n${lint.text}` : ""}`, details);
    },
  };
}

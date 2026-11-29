import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { resolvePath, textResult, throwIfAborted, withFileLock, type ToolOptions } from "./common.ts";

const parameters = Type.Object({
  path: Type.String({ description: "File path" }),
  content: Type.String({ description: "Full file content" }),
});

export interface WriteDetails {
  path: string;
  bytes: number;
}

export function createWriteTool(opts: ToolOptions): AgentTool<typeof parameters, WriteDetails> {
  return {
    name: "write",
    label: "Write",
    description: "Create or overwrite a file with the given content. Creates parent folders.",
    parameters,
    // Keep writes ordered with edits of the same file in one batch.
    executionMode: "sequential",
    async execute(_id, { path, content }, signal) {
      throwIfAborted(signal);
      const abs = resolvePath(opts.cwd, path);
      await withFileLock(abs, async () => {
        // The lock may have been held by another session while this run was stopped.
        throwIfAborted(signal);
        // A FIFO without a reader would block the write while holding the lock and the run slot.
        const info = await stat(abs).catch(() => null);
        if (info && !info.isFile()) throw new Error(`${path} is not a regular file`);
        await mkdir(dirname(abs), { recursive: true });
        throwIfAborted(signal);
        await writeFile(abs, content, "utf8");
      }, signal);
      const bytes = Buffer.byteLength(content, "utf8");
      return textResult(`Wrote ${bytes} bytes to ${path}`, { path: abs, bytes });
    },
  };
}

import type { AgentTool } from "@mariozechner/pi-agent-core";
import { createBashTool } from "./bash.ts";
import type { ToolOptions } from "./common.ts";
import { createEditTool } from "./edit.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";

export type { ToolOptions } from "./common.ts";
export { createBashTool, createEditTool, createReadTool, createWriteTool };

/** The agent tools of a session: read, write, edit, bash, all rooted at `cwd`. */
export function createTools(opts: ToolOptions): AgentTool<any>[] {
  return [createReadTool(opts), createWriteTool(opts), createEditTool(opts), createBashTool(opts)];
}

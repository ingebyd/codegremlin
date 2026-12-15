// `dev_server` (BRW-155): the project's dev server in the background, owned by the daemon (`dev-servers.ts`).
// Not in chats: a chat has no folder. Permission: `start` is asked like `bash` (SPEC 7); the rest only read or stop.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { DEFAULT_LOG_LINES, DevServerError, type DevServerManager } from "../dev-servers.ts";
import type { DevServerInfo } from "../protocol.ts";
import { MAX_OUTPUT_BYTES, resolvePath, textResult, throwIfAborted, truncateUtf8 } from "./common.ts";

/** The head line of `logs` (status, URL, command) at most: a long inline command is cut. */
const HEAD_BYTES = 2 * 1024;

export const DEV_SERVER_TOOL = "dev_server";

const parameters = Type.Object({
  action: Type.Union([Type.Literal("start"), Type.Literal("logs"), Type.Literal("stop"), Type.Literal("list")]),
  command: Type.Optional(Type.String({ description: "start: e.g. `pnpm dev`" })),
  cwd: Type.Optional(Type.String({ description: "start: folder, relative" })),
  port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "start: when the output prints no URL" })),
  id: Type.Optional(Type.String({ description: "logs, stop" })),
  tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: `logs: lines, default ${DEFAULT_LOG_LINES}` })),
});

export interface DevServerToolDetails {
  servers: DevServerInfo[];
}

function line(s: DevServerInfo): string {
  const state = s.status === "exited" ? `exited (code ${s.exitCode ?? "signal"})` : s.status;
  return `${s.id}  ${state}  ${s.url ?? "(no address yet)"}  \`${s.command}\` in ${s.cwd}`;
}

/**
 * The line `start` ends with when the session has the browser tools (BRW-158): where to check the server, by its URL,
 * so a small model takes the next step without building the address itself.
 */
export function browserHint(url: string): string {
  return `Check it in the browser: browser_navigate to ${url}, then browser_read and browser_console.`;
}

export interface DevServerToolOptions {
  /** The session has the `browser_*` tools (BRW-157): `start` says to open the URL with `browser_navigate`. */
  browser?: boolean;
}

/** The `dev_server` tool of session `sessionId`, whose working folder is `cwd`. */
export function createDevServerTool(manager: DevServerManager, sessionId: string, cwd: string, options: DevServerToolOptions = {}): AgentTool<typeof parameters, DevServerToolDetails> {
  return {
    name: DEV_SERVER_TOOL,
    label: "Dev server",
    description: "Run the project's dev server in the background. start waits until it answers and returns the URL (a running one is reused); logs, stop, list.",
    parameters,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      try {
        switch (args.action) {
          case "start": {
            if (!args.command?.trim()) throw new DevServerError("start needs command");
            const dir = args.cwd ? resolvePath(cwd, args.cwd) : cwd;
            const { server, reused } = await manager.start(sessionId, { command: args.command, cwd: dir, project: cwd, ...(args.port !== undefined ? { port: args.port } : {}) }, signal);
            let text = `${reused ? "Already running" : "Started"}: ${server.id} at ${server.url}\n\`${server.command}\` in ${server.cwd}`;
            if (options.browser && server.url) text += `\n${browserHint(server.url)}`;
            return textResult(text, { servers: [server] });
          }
          case "logs": {
            if (!args.id) throw new DevServerError("logs needs id");
            // The whole answer within the output limit: the head line (a long command cut) first, the log gets the rest.
            const head = truncateUtf8(line(manager.logs(sessionId, args.id, 1, 0).server), HEAD_BYTES);
            const { server, text } = manager.logs(sessionId, args.id, args.tail, MAX_OUTPUT_BYTES - Buffer.byteLength(head, "utf8") - 2);
            return textResult(truncateUtf8(`${head}\n\n${text.length > 0 ? text : "(no output)"}`, MAX_OUTPUT_BYTES), { servers: [server] });
          }
          case "stop": {
            if (!args.id) throw new DevServerError("stop needs id");
            const server = await manager.stop(sessionId, args.id);
            return textResult(`Stopped ${server.id} (\`${server.command}\`)`, { servers: [] });
          }
          case "list": {
            const servers = manager.list(sessionId);
            return textResult(servers.length > 0 ? servers.map(line).join("\n") : "No dev servers in this session", { servers });
          }
        }
        throw new DevServerError(`unknown action ${String(args.action)}`);
      } catch (err) {
        if (err instanceof DevServerError) throw new Error(`dev_server: ${err.message}`);
        throw err;
      }
    },
  };
}

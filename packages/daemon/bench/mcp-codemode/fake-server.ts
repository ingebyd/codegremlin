// One fake MCP server of the MCP-053 benchmark over stdio:
//
//   bun bench/mcp-codemode/fake-server.ts <server>    with BENCH_TOOLS=<total tool count> BENCH_STATE=<folder>
//
// It lists its share of the tools for that total (`serverPlan`) and answers with `handle` against the state
// folder of the run.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SERVERS, handle, serverPlan, type ServerName } from "./servers.ts";

const name = process.argv[2] as ServerName;
if (!SERVERS.includes(name)) throw new Error(`unknown server ${String(name)}`);
const stateDir = process.env.BENCH_STATE;
if (!stateDir) throw new Error("BENCH_STATE is required");
const tools = serverPlan(Number(process.env.BENCH_TOOLS))[name] ?? [];

const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (!tools.some((t) => t.name === req.params.name)) return { content: [{ type: "text", text: `unknown tool ${req.params.name}` }], isError: true };
  return handle(stateDir, name, req.params.name, req.params.arguments ?? {});
});
await server.connect(new StdioServerTransport());

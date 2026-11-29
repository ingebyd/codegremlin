// The stdio fake MCP server (`fake-mcp.ts`), run as `bun fake-mcp-stdio.ts`. Environment switches:
// - FAKE_MCP_LOG: a file each event is appended to (`start <pid>`, `cancelled slow`);
// - FAKE_MCP_FAIL: write it to stderr and exit 2 before answering anything (a broken server);
// - FAKE_MCP_NOISE: lines of stderr written at start (for the log cut);
// - FAKE_MCP_DELAY: milliseconds to wait before answering `initialize` (a slow start);
// - FAKE_MCP_RICH: also the tools of MCP-048's tests (`big`, `media`, `structured`, `shaped`, `write_note`).
import { appendFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fakeMcpServer } from "./fake-mcp.ts";

const log = (line: string) => {
  if (process.env.FAKE_MCP_LOG) appendFileSync(process.env.FAKE_MCP_LOG, `${line}\n`);
};

if (process.env.FAKE_MCP_FAIL) {
  process.stderr.write(`${process.env.FAKE_MCP_FAIL}\n`);
  process.exit(2);
}
log(`start ${process.pid}`);
process.stderr.write(`fake mcp started ${process.pid}\n`);
for (let i = 0; i < Number(process.env.FAKE_MCP_NOISE ?? 0); i++) process.stderr.write(`noise ${i} ${"x".repeat(2000)}\n`);

if (process.env.FAKE_MCP_DELAY) await Bun.sleep(Number(process.env.FAKE_MCP_DELAY));
const server = fakeMcpServer({ canExit: true, rich: !!process.env.FAKE_MCP_RICH, onCancelled: (tool) => log(`cancelled ${tool}`) });
await server.connect(new StdioServerTransport());

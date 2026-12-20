// DaemonClient and MCP servers limited to projects (MCP-181): `projects` of `mcp.add` / `mcp.update` goes to a daemon
// of protocol 44, comes back in the server's info; an older daemon would ignore it, so nothing is sent.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { DaemonClient, supportsMcpProjects } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let d: TestDaemon;
let c: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
  d = await startDaemon(home, 0);
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
});

afterEach(async () => {
  c.stop();
  await d.stop();
  await home.dispose();
});

test("projects go with add and update and come back; null makes the server global", async () => {
  expect(supportsMcpProjects(c.getState().protocol)).toBe(true);
  const project = await realpath(home.project);
  const added = await c.addMcpServer("fs", { command: "npx", projects: [project] });
  expect(added.projects).toEqual([project]);
  expect((await c.updateMcpServer("fs", { projects: null })).projects).toBeUndefined();
  await expect(c.updateMcpServer("fs", { projects: [] })).rejects.toMatchObject({ error: { code: "mcp_server_invalid", params: { field: "projects" } } });
});

test("an older daemon gets no projects: refused before anything is sent", async () => {
  (c as unknown as { state: ClientState }).state = { ...c.getState(), protocol: { daemon: 43, client: 44, match: "daemon_outdated" } };
  await expect(c.addMcpServer("fs", { command: "npx", projects: ["/w/p"] })).rejects.toMatchObject({ command: "mcp.add", error: { code: "unsupported_by_daemon" } });
  await expect(c.updateMcpServer("fs", { projects: null })).rejects.toMatchObject({ command: "mcp.update", error: { code: "unsupported_by_daemon" } });
  // `direct` to a daemon before protocol 62 (MCP-183): refused the same way.
  (c as unknown as { state: ClientState }).state = { ...c.getState(), protocol: { daemon: 61, client: 62, match: "daemon_outdated" } };
  await expect(c.addMcpServer("fs", { command: "npx", direct: true })).rejects.toMatchObject({ command: "mcp.add", error: { code: "unsupported_by_daemon" } });
  await expect(c.updateMcpServer("fs", { direct: null })).rejects.toMatchObject({ command: "mcp.update", error: { code: "unsupported_by_daemon" } });
  // Without the field it still goes (and fails as the daemon says: no such server).
  await expect(c.updateMcpServer("fs", { timeoutMs: 5000 })).rejects.toMatchObject({ error: { code: "unknown_mcp_server" } });
});

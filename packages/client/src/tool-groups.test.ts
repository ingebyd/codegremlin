// DaemonClient and tool groups on demand (TOOL-173): the group a session turned on reaches its meta and its context
// usage, and the settings («Группы с начала сессии») are read and changed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { DaemonClient } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let d: TestDaemon;
let c: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
  d = await startDaemon(home, 0, undefined, { toolGroups: true });
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
});

afterEach(async () => {
  c.stop();
  await d.stop();
  await home.dispose();
});

const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

test("a group turned on reaches the session's meta and its context usage", async () => {
  d.llm.reply({ toolCalls: [{ name: "tools_enable", args: { name: "drawing" } }] }, { text: ["On."] });
  const id = await c.create({ chat: true, cwd: "", prompt: "hi" });
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  const meta = await waitFor(c, (s) => session(s, id)?.context?.groups !== undefined, "groups");
  expect(session(meta, id)?.toolGroups).toEqual(["drawing"]);
  expect(session(meta, id)?.context?.groups?.map((g) => g.name)).toEqual(["drawing"]);
  expect(session(meta, id)?.context?.groups?.[0]?.tokens).toBeGreaterThan(0);
});

test("toolGroupsSettings reads and changes the start groups; a wrong one is refused", async () => {
  await waitFor(c, (s) => s.toolGroups.settings !== null, "init settings");
  expect(c.getState().toolGroups.settings).toEqual({ startGroups: [] });
  expect(await c.toolGroupsSettings({ startGroups: ["web", "browser"] })).toEqual({ startGroups: ["web", "browser"] });
  expect(c.getState().toolGroups.settings).toEqual({ startGroups: ["web", "browser"] });
  await expect(c.toolGroupsSettings({ startGroups: ["teleport" as never] })).rejects.toMatchObject({ error: { code: "tool_groups_settings_invalid", params: { field: "startGroups" } } });
});

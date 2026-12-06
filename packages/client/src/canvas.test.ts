// DaemonClient and the canvases against a real daemon (CNV-169): list, read and edit a session's canvas; every client
// hears of the change (`canvasChange`); errors come back as `CommandError`s with the daemon's codes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DaemonClient, supportsCanvas } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let project: string;
let d: TestDaemon;
let c: DaemonClient;
let other: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
  project = await realpath(home.project);
  await mkdir(join(project, "site"));
  d = await startDaemon(home, 0);
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  other = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  other.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  await waitFor(other, (s) => s.connection.status === "connected", "other connected");
});

afterEach(async () => {
  c.stop();
  other.stop();
  await d.stop();
  await home.dispose();
});

const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

test("create, edit, list and read a canvas; the other window gets the change", async () => {
  expect(supportsCanvas(c.getState().protocol)).toBe(true);
  const id = await c.create({ cwd: project, inPlace: true, prompt: "hi" });
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  expect(await c.canvasList(id)).toEqual([]);
  const made = await c.canvasUpdate(id, "site/flow.canvas.json", [{ op: "add", node: { id: "a", kind: "block", shape: "box", x: 0, y: 0, w: 200, h: 80, label: "Start" } }], { create: true });
  expect(made).toMatchObject({ path: "site/flow.canvas.json", doc: { version: 1, nodes: [{ id: "a", label: "Start" }], edges: [] } });
  const seen = await waitFor(other, (s) => s.canvasChange?.rev === made.rev, "change");
  expect(seen.canvasChange).toMatchObject({ sessionId: id, path: "site/flow.canvas.json", doc: made.doc });
  const moved = await c.canvasUpdate(id, "site/flow.canvas.json", [{ op: "update", id: "a", x: 50 }]);
  expect(moved.doc.nodes[0]).toMatchObject({ x: 50 });
  expect(await c.canvasRead(id, "site/flow.canvas.json")).toEqual(moved);
  expect((await c.canvasList(id)).map((x) => x.path)).toEqual(["site/flow.canvas.json"]);
  expect(JSON.parse(await readFile(join(project, "site", "flow.canvas.json"), "utf8")).nodes[0].x).toBe(50);
  await expect(c.canvasRead(id, "../x.canvas.json")).rejects.toMatchObject({ command: "canvas.read", error: { code: "canvas_path", params: { reason: "outside" } } });
  await expect(c.canvasUpdate(id, "site/flow.canvas.json", [{ op: "update", id: "a", w: 1 }])).rejects.toMatchObject({ error: { code: "canvas_invalid", params: { reason: "size" } } });
});

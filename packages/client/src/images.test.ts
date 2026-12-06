// DaemonClient and images in user messages (POLISH-176): `create` and `prompt` carry them, the transcript shows them,
// `readImage` brings one back; a daemon before protocol 42 gets none (`unsupported_by_daemon`, nothing sent).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { DaemonClient, supportsImages } from "./client.ts";
import type { ClientState, PromptImage } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let project: string;
let d: TestDaemon;
let c: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
  project = await realpath(home.project);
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

const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const image: PromptImage = { name: "image.png", mimeType: "image/png", data: PNG };
const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

test("create and prompt send images; the transcript has them; readImage reads one back", async () => {
  expect(supportsImages(c.getState().protocol)).toBe(true);
  const id = await c.create({ cwd: project, inPlace: true, prompt: "", images: [image] });
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  await c.open(id);
  c.prompt(id, "and this", [{ ...image, name: "shot.png" }]);
  const s = await waitFor(c, (st) => (st.transcript?.messages.filter((m) => m.role === "user").length ?? 0) === 2, "two messages");
  const users = s.transcript!.messages.filter((m) => m.role === "user");
  expect(users.map((m) => (m.role === "user" ? m.images?.map((x) => x.name) : []))).toEqual([["image.png"], ["shot.png"]]);
  expect(existsSync(join(home.home, "images", id, "shot.png"))).toBe(true);
  expect(await c.readImage(id, "shot.png")).toEqual({ name: "shot.png", mimeType: "image/png", data: PNG });
  await expect(c.readImage(id, "none.png")).rejects.toMatchObject({ command: "image.read", error: { code: "image_not_found" } });
});

test("an older daemon gets no images: nothing is sent", async () => {
  const id = await c.create({ cwd: project, inPlace: true, prompt: "hi" });
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  // As if the daemon spoke protocol 39.
  (c as unknown as { state: ClientState }).state = { ...c.getState(), protocol: { daemon: 41, client: 42, match: "daemon_outdated" } };
  expect(c.prompt(id, "x", [image])).toBeNull();
  expect(c.getState().errors.at(-1)).toMatchObject({ command: "prompt", error: { code: "unsupported_by_daemon" } });
  await expect(c.create({ cwd: project, inPlace: true, prompt: "x", images: [image] })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
  await expect(c.readImage(id, "image.png")).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
});

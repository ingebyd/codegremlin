// REL-253 (1): a session held to local connections (`ownServersOnly`, CONN-252) is saved so that a daemon of protocol 56-60,
// which does not know the field but reads `localOnly` as "local connections only", holds it too; this daemon reads it back
// as it was.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localModel } from "./models.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";

let root: string;
let store: SessionStore<SessionRecord>;
const managers: SessionManager[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-rel253-"));
  store = new SessionStore<SessionRecord>(join(root, "sessions"));
});
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function daemon() {
  const llm = createFakeLlm();
  const manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: () => [], store });
  managers.push(manager);
  await manager.restore();
  return { manager, llm };
}

const file = (id: string) => join(root, "sessions", `${id}.json`);

test("saved with `localOnly` and its mark for older daemons; read back as `ownServersOnly` only", async () => {
  const { manager, llm } = await daemon();
  llm.reply({ text: ["done"] });
  const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", permissionMode: "bypass", ownServersOnly: true });
  await manager.shutdown();
  const saved = JSON.parse(await readFile(file(s.id), "utf8"));
  // What a daemon of protocol 56-60 reads: held to local connections.
  expect(saved).toMatchObject({ ownServersOnly: true, localOnly: true, localOnlyForOldDaemons: true });
  // The live session never had it.
  expect(s.localOnly).toBeUndefined();
  const again = await daemon();
  const back = again.manager.get(s.id)!;
  expect(back.ownServersOnly).toBe(true);
  expect(back.localOnly).toBeUndefined();
  expect(back).not.toHaveProperty("localOnlyForOldDaemons");
});

test("`localOnly` without the mark stays: the stricter hold is never dropped", async () => {
  const { manager, llm } = await daemon();
  llm.reply({ text: ["done"] });
  const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", permissionMode: "bypass", localOnly: true });
  await manager.shutdown();
  const saved = JSON.parse(await readFile(file(s.id), "utf8"));
  expect(saved.localOnlyForOldDaemons).toBeUndefined();
  await writeFile(file(s.id), JSON.stringify({ ...saved, ownServersOnly: true }));
  const back = (await daemon()).manager.get(s.id)!;
  expect(back.localOnly).toBe(true);
});

test("astra: a record saved before the mark (0.11.4 to 0.11.8) is saved again on restore, with no turn run", async () => {
  const { manager, llm } = await daemon();
  llm.reply({ text: ["done"] });
  const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", permissionMode: "bypass", ownServersOnly: true });
  await manager.shutdown();
  // As 0.11.8 saved it: `ownServersOnly` alone.
  const { localOnly: _l, localOnlyForOldDaemons: _m, ...old } = JSON.parse(await readFile(file(s.id), "utf8"));
  await writeFile(file(s.id), JSON.stringify(old));
  const again = await daemon();
  expect(again.manager.get(s.id)!.ownServersOnly).toBe(true);
  for (let i = 0; i < 50; i++) {
    const saved = JSON.parse(await readFile(file(s.id), "utf8"));
    if (saved.localOnly === true) break;
    await Bun.sleep(20);
  }
  expect(JSON.parse(await readFile(file(s.id), "utf8"))).toMatchObject({ ownServersOnly: true, localOnly: true, localOnlyForOldDaemons: true });
});

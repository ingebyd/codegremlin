// Images in user messages (POLISH-176): checked, saved in the session's images folder, sent to a model that sees images
// as images and to one that does not as a line, kept by the record across a restart and by a compaction.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SYSTEM_PROMPT, createSummaryMethod } from "./compaction/summary.ts";
import { localModel } from "./models.ts";
import { MAX_SNAPSHOT_IMAGES_BASE64, type ChatMessage, type PromptImage } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { imageFileName, noVisionLine, promptImagesOf, readOwnFile, saveImages, withoutUserImages } from "./user-images.ts";

let root: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-images-"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** A tiny PNG's bytes as base64 (the daemon does not decode images, only checks the base64). */
const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const JPEG = "/9j/4AAQSkZJRg==";
const png = (name = "image.png"): PromptImage => ({ name, mimeType: "image/png", data: PNG });

function setup(opts: Partial<SessionManagerOptions> & { vision?: boolean; llm?: FakeLlm; summary?: FakeLlm } = {}) {
  const { vision, llm: given, summary: givenSummary, ...rest } = opts;
  const llm = given ?? createFakeLlm();
  const summary = givenSummary ?? createFakeLlm();
  const streamFn: StreamFn = (model, context, o) =>
    context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, o) : llm.streamFn(model, context, o);
  const model = (id: string): Model<any> => {
    const m = localModel(id, 100_000, "http://llm.test/v1");
    return vision ? { ...m, input: ["text", "image"] } : m;
  };
  const manager = new SessionManager({
    streamFn,
    modelFactory: (id) => model(id),
    toolsFactory: () => [],
    imagesDir: join(root, "home", "images"),
    designsDir: join(root, "home", "designs"),
    scratchDir: join(root, "home", "scratch"),
    taskTools: false,
    questionTool: false,
    chapterTool: false,
    planTool: false,
    chipProposalTool: false,
    turnSummaryTool: false,
    drawingTools: false,
    devServerTool: false,
    ...rest,
  });
  managers.push(manager);
  return { manager, llm, summary };
}

function settled(m: SessionManager, id: string): Promise<string> {
  return new Promise((resolve) => {
    const check = () => {
      const s = m.get(id);
      if (s && ["done", "error", "stopped"].includes(s.status)) {
        off();
        resolve(s.status);
      }
    };
    const off = m.subscribe(() => check());
    check();
  });
}

const userMessages = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "user" }> => x.role === "user");

/** The content blocks of the last user message of a model request. */
function lastUser(llm: FakeLlm, call: number): unknown {
  const msgs = llm.calls[call]!.messages.filter((x) => x.role === "user");
  return msgs.at(-1)!.content;
}

describe("checks", () => {
  test("types, data, size and count are checked; a name becomes a plain file name of its type", () => {
    expect(promptImagesOf(undefined)).toEqual([]);
    expect(promptImagesOf([png()])).toEqual([png()]);
    expect(() => promptImagesOf([{ name: "a.svg", mimeType: "image/svg+xml", data: PNG }])).toThrow(expect.objectContaining({ code: "image_invalid", params: { reason: "type" } }));
    expect(() => promptImagesOf([{ name: "a.png", mimeType: "image/png", data: "not base64!" }])).toThrow(expect.objectContaining({ params: { reason: "data" } }));
    expect(() => promptImagesOf([png(), png(), png(), png(), png()])).toThrow(expect.objectContaining({ params: { reason: "count" } }));
    expect(() => promptImagesOf([{ name: "a.png", mimeType: "image/png", data: "A".repeat(3 * 1024 * 1024 + 4) }])).toThrow(expect.objectContaining({ params: { reason: "size" } }));
    expect(imageFileName("../../etc/passwd", "image/png")).toBe("passwd.png");
    expect(imageFileName(".hidden.jpeg", "image/jpeg")).toBe("hidden.jpg");
    expect(imageFileName("", "image/webp")).toBe("image.webp");
    expect(imageFileName("photo.PNG", "image/gif")).toBe("photo.gif");
  });

  test("a model without vision reads a line for each picture, after the text", () => {
    const view = withoutUserImages([
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: PNG, mimeType: "image/png" }], timestamp: 1, images: ["shot.png"] } as never,
    ]);
    expect(view[0]).toMatchObject({ role: "user", content: `look\n\n${noVisionLine("shot.png")}` });
    expect(noVisionLine("image.png")).toBe("[картинка image.png: модель не видит изображения]");
  });
});

describe("sessions", () => {
  test("a vision model gets the picture as an image; it is saved in the session's images folder and shown in the transcript", async () => {
    const { manager, llm } = setup({ vision: true });
    const s = await manager.create({ cwd: root, prompt: "what is on it?", model: "m", inPlace: true, permissionMode: "bypass", images: [png("screen shot.png")] });
    await settled(manager, s.id);
    expect(lastUser(llm, 0)).toEqual([
      { type: "text", text: "what is on it?" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
    const file = join(root, "home", "images", s.id, "screen shot.png");
    expect((await readFile(file)).equals(Buffer.from(PNG, "base64"))).toBe(true);
    // Never in the project folder: git and the changes view do not see it.
    expect(existsSync(join(root, "screen shot.png"))).toBe(false);
    const [user] = userMessages(manager, s.id);
    expect(user).toMatchObject({ text: "what is on it?", images: [{ name: "screen shot.png", mimeType: "image/png", bytes: 16, data: PNG }] });
    expect(manager.readImage(s.id, "screen shot.png")).toEqual({ name: "screen shot.png", mimeType: "image/png", data: PNG });
    expect(() => manager.readImage(s.id, "other.png")).toThrow(expect.objectContaining({ code: "image_not_found" }));
  });

  test("a model without vision gets the line in place of the picture; the message is still sent and the picture kept", async () => {
    const { manager, llm } = setup({ vision: false });
    const s = await manager.create({ cwd: root, prompt: "hi", model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    manager.prompt(s.id, "", [png()]);
    await settled(manager, s.id);
    await Bun.sleep(5);
    await settled(manager, s.id);
    expect(lastUser(llm, 1)).toBe(noVisionLine("image.png"));
    expect(userMessages(manager, s.id)[1]).toMatchObject({ text: "", images: [{ name: "image.png" }] });
    expect(existsSync(join(root, "home", "images", s.id, "image.png"))).toBe(true);
  });

  test("names stay unique in the session; a blank message needs a picture; a bad picture sends nothing", async () => {
    const { manager } = setup({ vision: true });
    const s = await manager.create({ cwd: root, prompt: "go", model: "m", inPlace: true, permissionMode: "bypass", images: [png()] });
    await settled(manager, s.id);
    manager.prompt(s.id, "two more", [png(), { name: "image.jpg", mimeType: "image/jpeg", data: JPEG }]);
    await settled(manager, s.id);
    expect(userMessages(manager, s.id)[1]!.images!.map((x) => x.name)).toEqual(["image-2.png", "image.jpg"]);
    expect(() => manager.prompt(s.id, "  ")).toThrow(expect.objectContaining({ code: "text_required" }));
    expect(() => manager.prompt(s.id, "x", [{ name: "a", mimeType: "image/bmp", data: PNG }])).toThrow(expect.objectContaining({ code: "image_invalid" }));
    expect(userMessages(manager, s.id)).toHaveLength(2);
  });

  test("a chat keeps its pictures in its own folder; a delete takes them away", async () => {
    const { manager } = setup({ vision: true });
    const s = await manager.create({ cwd: "", chat: true, prompt: "", model: "m", permissionMode: "bypass", images: [png()] });
    // A message of only a picture is titled by it.
    expect(s.title).toBe("image.png");
    await settled(manager, s.id);
    const dir = join(root, "home", "designs", s.id, "images");
    expect(existsSync(join(dir, "image.png"))).toBe(true);
    await manager.delete(s.id);
    expect(existsSync(dir)).toBe(false);

    const c = await manager.create({ cwd: root, prompt: "x", model: "m", inPlace: true, permissionMode: "bypass", images: [png()] });
    await settled(manager, c.id);
    await manager.delete(c.id);
    expect(existsSync(join(root, "home", "images", c.id))).toBe(false);
  });

  test("a create that fails leaves no images folder", async () => {
    const { manager } = setup({ vision: true });
    await expect(manager.create({ cwd: join(root, "missing"), prompt: "x", model: "m", images: [png()] })).rejects.toBeDefined();
    expect(existsSync(join(root, "home", "images")) ? (await Array.fromAsync(new Bun.Glob("*").scan(join(root, "home", "images")))).length : 0).toBe(0);
  });

  test("the picture survives a daemon restart: the next request still has it as an image", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const first = setup({ vision: true, store });
    const s = await first.manager.create({ cwd: root, prompt: "remember this", model: "m", inPlace: true, permissionMode: "bypass", images: [png()] });
    await settled(first.manager, s.id);
    await first.manager.shutdown();

    const second = setup({ vision: true, store });
    await second.manager.restore();
    expect(userMessages(second.manager, s.id)[0]).toMatchObject({ images: [{ name: "image.png", data: PNG }] });
    second.manager.prompt(s.id, "what was it?");
    await Bun.sleep(5);
    await settled(second.manager, s.id);
    const firstUser = second.llm.calls[0]!.messages.find((x) => x.role === "user")!;
    expect(firstUser.content).toEqual([
      { type: "text", text: "remember this" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
    // A name taken before the restart is not taken again.
    second.manager.prompt(s.id, "and this", [png()]);
    await Bun.sleep(5);
    await settled(second.manager, s.id);
    expect(userMessages(second.manager, s.id).at(-1)!.images![0]!.name).toBe("image-2.png");
  });

  test("after a compaction the picture stays in the transcript, and a kept one still goes to the model as an image", async () => {
    const { manager, llm, summary } = setup({ vision: true, compactionMethod: () => createSummaryMethod({ keepShare: 0.5 }) });
    llm.reply({ text: [`Long answer. ${"words ".repeat(3000)}`] }, { text: ["It is a cat."] });
    const s = await manager.create({ cwd: root, prompt: `first task ${"text ".repeat(3000)}`, model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    manager.prompt(s.id, "and this picture?", [png()]);
    await Bun.sleep(5);
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY."] });
    await manager.compact(s.id);
    expect(manager.snapshot(s.id).some((m) => m.role === "compaction")).toBe(true);
    expect(userMessages(manager, s.id)[1]).toMatchObject({ images: [{ name: "image.png", data: PNG }] });
    manager.prompt(s.id, "again?");
    await Bun.sleep(5);
    await settled(manager, s.id);
    const req = llm.calls.at(-1)!.messages;
    expect(req.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((c) => c.type === "image" && c.data === PNG))).toBe(true);
  });

  test("a snapshot over its images budget sends a picture without data; image.read brings it", async () => {
    const { manager } = setup({ vision: true });
    const s = await manager.create({ cwd: root, prompt: "a", model: "m", inPlace: true, permissionMode: "bypass", images: [png()] });
    await settled(manager, s.id);
    const { capSnapshotImages } = await import("./sessions.ts");
    const capped = capSnapshotImages(manager.snapshot(s.id), 0);
    const user = capped.find((m) => m.role === "user") as Extract<ChatMessage, { role: "user" }>;
    expect(user.images).toEqual([{ name: "image.png", mimeType: "image/png", bytes: 16 }]);
  });
});

describe("codex round 1", () => {
  test("no picture is written through a link on the way to the images folder, and a delete never removes one there", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    mkdirSync(join(root, "home", "designs"), { recursive: true });
    const { manager } = setup({ vision: true });
    const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", permissionMode: "bypass" });
    await settled(manager, s.id);
    // The chat's own folder is a link out: its pictures may not go there.
    await rm(join(root, "home", "designs", s.id), { recursive: true, force: true });
    symlinkSync(outside, join(root, "home", "designs", s.id));
    expect(() => manager.prompt(s.id, "x", [png()])).toThrow(expect.objectContaining({ code: "image_failed" }));
    expect(existsSync(join(outside, "images"))).toBe(false);
    mkdirSync(join(outside, "images"));
    writeFileSync(join(outside, "images", "keep.png"), "x");
    await manager.delete(s.id);
    expect(existsSync(join(outside, "images", "keep.png"))).toBe(true);

    // The root of the other sessions' images is a link: refused too.
    symlinkSync(outside, join(root, "home", "images"));
    await expect(manager.create({ cwd: root, prompt: "x", model: "m", inPlace: true, images: [png()] })).rejects.toMatchObject({ code: "image_failed" });
    expect(readdirSync(outside)).toEqual(["images"]);
  });

  test("a batch that fails half way takes back the files it wrote", async () => {
    const dir = join(root, "home", "images", "s1");
    mkdirSync(dir, { recursive: true });
    // A link that goes nowhere looks free (`existsSync`) but cannot be opened (O_EXCL, O_NOFOLLOW): the second fails.
    symlinkSync(join(root, "nowhere"), join(dir, "b.png"));
    expect(() => saveImages({ base: join(root, "home", "images"), parts: ["s1"] }, [png("a.png"), png("b.png")], new Set())).toThrow(
      expect.objectContaining({ code: "image_failed" }),
    );
    expect(existsSync(join(dir, "a.png"))).toBe(false);
  });

  test("an overflow retry sends the line, not the picture, to a model without vision", async () => {
    const { manager, llm, summary } = setup({ vision: false, compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    // Long enough that a summary of it is smaller (a compaction that saves nothing is refused).
    const s = await manager.create({ cwd: root, prompt: `first ${"Some context for the task. ".repeat(60)}`, model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    llm.reply({ error: "400 tokens to keep from the initial prompt is greater than the context length" }, { text: ["ok"] });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "look", [png()]);
    await Bun.sleep(5);
    const end = await settled(manager, s.id);
    expect([end, manager.get(s.id)!.error]).toEqual(["done", undefined]);
    const retry = llm.calls.at(-1)!.messages;
    expect(retry.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === "image"))).toBe(false);
    expect(lastUser(llm, llm.calls.length - 1)).toBe(`look\n\n${noVisionLine("image.png")}`);
  });

  test("a delete removes the pictures of a prompt that never ran", async () => {
    const { manager, llm } = setup({ vision: true, maxConcurrent: 1 });
    const gate = deferred();
    llm.reply({ text: ["busy"], gate: gate.promise });
    const block = await manager.create({ cwd: root, prompt: "busy", model: "m", inPlace: true, permissionMode: "bypass" });
    await llm.waitForCall(1);
    const s = await manager.create({ cwd: root, prompt: "x", model: "m", inPlace: true, permissionMode: "bypass", images: [png()] });
    expect(manager.get(s.id)!.status).toBe("queued");
    expect(existsSync(join(root, "home", "images", s.id, "image.png"))).toBe(true);
    await manager.delete(s.id);
    expect(existsSync(join(root, "home", "images", s.id))).toBe(false);
    gate.resolve();
    await settled(manager, block.id);
  });

  test("open sends the waiting messages' pictures within the one budget, the newest first; the rest by image.read", async () => {
    const { manager, llm } = setup({ vision: true });
    const big = (name: string): PromptImage => ({ name, mimeType: "image/png", data: "A".repeat(3 * 1024 * 1024) });
    const gate = deferred();
    llm.reply({ text: ["working"], gate: gate.promise });
    const s = await manager.create({ cwd: root, prompt: "a", model: "m", inPlace: true, permissionMode: "bypass", images: [png()] });
    await llm.waitForCall(1);
    manager.prompt(s.id, "more", [big("1.png"), big("2.png"), big("3.png")]);
    const { messages, waiting } = manager.opening(s.id);
    const sent = [...messages, ...waiting].flatMap((m) => (m.role === "user" ? (m.images ?? []) : []));
    expect(sent.reduce((n, x) => n + (x.data?.length ?? 0), 0)).toBeLessThanOrEqual(MAX_SNAPSHOT_IMAGES_BASE64);
    const pictures = (waiting[0] as Extract<ChatMessage, { role: "user" }>).images!;
    expect(pictures.map((x) => x.name)).toEqual(["1.png", "2.png", "3.png"]);
    expect(pictures.some((x) => x.data === undefined)).toBe(true);
    expect(manager.waiting(s.id)[0]).toMatchObject({ images: pictures });
    expect(manager.readImage(s.id, "1.png").data.length).toBe(3 * 1024 * 1024);
    gate.resolve();
    await settled(manager, s.id);
  });
});

describe("codex round 2", () => {
  test("open caps the transcript and the waiting messages once: an older picture keeps its data when room is left", async () => {
    const { manager, llm } = setup({ vision: true });
    const sized = (name: string, mib: number): PromptImage => ({ name, mimeType: "image/png", data: "A".repeat(mib * 1024 * 1024) });
    const s = await manager.create({ cwd: root, prompt: "x", model: "m", inPlace: true, permissionMode: "bypass", images: [sized("x.png", 1)] });
    await settled(manager, s.id);
    for (const name of ["a.png", "b.png"]) {
      manager.prompt(s.id, name, [sized(name, 3)]);
      await Bun.sleep(5);
      await settled(manager, s.id);
    }
    // The transcript alone: the two newest fill the budget, the oldest goes without data.
    expect(userMessages(manager, s.id)[0]!.images![0]!.data).toBeUndefined();
    const gate = deferred();
    llm.reply({ text: ["working"], gate: gate.promise });
    manager.prompt(s.id, "go");
    await Bun.sleep(5);
    manager.prompt(s.id, "and c", [sized("c.png", 1)]);
    const { messages, waiting } = manager.opening(s.id);
    const named = (n: string) => [...messages, ...waiting].flatMap((m) => (m.role === "user" ? (m.images ?? []) : [])).find((x) => x.name === n)!;
    expect(named("c.png").data).toBeDefined();
    expect(named("b.png").data).toBeDefined();
    expect(named("a.png").data).toBeUndefined();
    expect(named("x.png").data).toBeDefined();
    gate.resolve();
    await settled(manager, s.id);
  });
});

describe("protocol", () => {
  test("create and prompt carry images; image.read answers with the data; a bad one is an error", async () => {
    const { manager, llm } = setup({ vision: true });
    const server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "m", contextWindow: 100_000 }] }),
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
    servers.push(server);
    const client = await TestClient.connect(server.url);
    clients.push(client);
    client.send({ t: "hello", token: TEST_TOKEN });
    await client.waitFor("init");
    client.send({ t: "create", reqId: "r1", cwd: root, inPlace: true, prompt: "see", model: "m", images: [png()] });
    const { id } = await client.waitFor("created");
    await client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(lastUser(llm, 0)).toEqual([
      { type: "text", text: "see" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
    client.send({ t: "image.read", reqId: "r2", id, name: "image.png" });
    expect(await client.waitFor("image")).toMatchObject({ reqId: "r2", id, name: "image.png", mimeType: "image/png", data: PNG });
    client.send({ t: "prompt", id, text: "x", images: [{ name: "a.svg", mimeType: "image/svg+xml", data: PNG }] });
    expect(await client.waitFor("error")).toMatchObject({ code: "image_invalid", params: { reason: "type" } });
    client.send({ t: "image.read", reqId: "r3", id, name: "nope.png" });
    expect(await client.waitFor("error", (m) => m.reqId === "r3")).toMatchObject({ code: "image_not_found" });
  });
});

describe("REL-193", () => {
  test("a model without vision: the window is measured with the lines it gets, not the pictures; the pictures stay", async () => {
    const window = 8192;
    const model = (id: string): Model<any> => localModel(id, window, "http://llm.test/v1");
    const { manager, llm, summary } = setup({ vision: false, modelFactory: model, compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    const s = await manager.create({ cwd: root, prompt: "hi", model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    // Eight pictures: 8000 tokens as pictures, over the threshold of the window; a few lines as the model gets them.
    for (const batch of ["a", "b"]) {
      manager.prompt(s.id, `look ${batch}`, [1, 2, 3, 4].map((n) => png(`${batch}${n}.png`)));
      await Bun.sleep(5);
      await settled(manager, s.id);
    }
    expect(summary.calls.length).toBe(0);
    expect(manager.snapshot(s.id).some((m) => m.role === "compaction")).toBe(false);
    expect(manager.get(s.id)!.context!.tokens).toBeLessThan(2000);
    expect(lastUser(llm, llm.calls.length - 1)).toBe(`look b\n\n${["b1", "b2", "b3", "b4"].map((n) => noVisionLine(`${n}.png`)).join("\n")}`);
    expect(userMessages(manager, s.id).flatMap((m) => m.images ?? []).length).toBe(8);
  });

  test("after a change from a vision model to one without: the old model's counts of the pictures do not hold (codex round 1)", async () => {
    const model = (id: string): Model<any> => {
      const m = localModel(id, 6000, "http://llm.test/v1");
      return id === "eye" ? { ...m, input: ["text", "image"] } : m;
    };
    const { manager, llm, summary } = setup({ modelFactory: model, connections: [{ id: "a" }], compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    const s = await manager.create({ cwd: root, prompt: "hi", model: "eye", connectionId: "a", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    // The vision model's server counted the four pictures as pictures: most of the window.
    llm.reply({ text: ["ok"], usage: { input: 5500, output: 10 } }, { text: ["fine"] });
    manager.prompt(s.id, "look", [1, 2, 3, 4].map((n) => png(`a${n}.png`)));
    await Bun.sleep(5);
    await settled(manager, s.id);
    expect(manager.get(s.id)!.context!.tokens).toBeGreaterThan(5000);
    await manager.setModel(s.id, { connectionId: "a", modelId: "text" });
    expect(manager.get(s.id)!.context!.tokens).toBeLessThan(1000);
    manager.prompt(s.id, "and now?");
    await Bun.sleep(5);
    await settled(manager, s.id);
    expect(summary.calls.length).toBe(0);
    expect(lastUser(llm, llm.calls.length - 1)).toBe("and now?");
  });

  test("a compaction that keeps a picture: a model without vision is measured with the line after it (codex round 1)", async () => {
    const { manager, llm, summary } = setup({ vision: false, compactionMethod: () => createSummaryMethod({ keepShare: 0.5 }) });
    llm.reply({ text: [`Long answer. ${"words ".repeat(3000)}`] }, { text: ["A line only."] });
    const s = await manager.create({ cwd: root, prompt: `first task ${"text ".repeat(3000)}`, model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    manager.prompt(s.id, "and this picture?", [png()]);
    await Bun.sleep(5);
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY."] });
    const ends: { tokensBefore: number; tokensAfter: number }[] = [];
    manager.subscribe((e) => {
      if (e.t === "compactionEnd" && e.compaction) ends.push(e.compaction);
    });
    await manager.compact(s.id);
    // The kept message's picture is a line for this model, not 1000 tokens.
    expect(manager.get(s.id)!.context!.tokens).toBeLessThan(500);
    // Before and after in the same units (codex round 2).
    expect(ends[0]!.tokensAfter).toBeLessThan(500);
  });

  test("the same model on a connection without vision: the vision connection's counts do not hold (codex round 2)", async () => {
    const model = (id: string, connectionId: string): Model<any> => {
      const m = localModel(id, 6000, "http://llm.test/v1");
      return connectionId === "eye" ? { ...m, input: ["text", "image"] } : m;
    };
    const { manager, llm, summary } = setup({ modelFactory: model, connections: [{ id: "eye" }, { id: "text" }], compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    const s = await manager.create({ cwd: root, prompt: "hi", model: "m", connectionId: "eye", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    llm.reply({ text: ["ok"], usage: { input: 5500, output: 10 } }, { text: ["fine"] });
    manager.prompt(s.id, "look", [1, 2, 3, 4].map((n) => png(`c${n}.png`)));
    await Bun.sleep(5);
    await settled(manager, s.id);
    await manager.setModel(s.id, { connectionId: "text", modelId: "m" });
    expect(manager.get(s.id)!.context!.tokens).toBeLessThan(1000);
    manager.prompt(s.id, "and now?");
    await Bun.sleep(5);
    await settled(manager, s.id);
    expect(summary.calls.length).toBe(0);
  });
});

test("readOwnFile: a regular file within the limit; never a link, a FIFO (no block), a folder or a larger file (REL-206)", () => {
  const file = join(root, "a.png");
  writeFileSync(file, "abcdef");
  expect(readOwnFile(file, 6)?.toString()).toBe("abcdef");
  expect(readOwnFile(file, 5)).toBeUndefined();
  symlinkSync(file, join(root, "link.png"));
  expect(readOwnFile(join(root, "link.png"), 100)).toBeUndefined();
  expect(Bun.spawnSync(["mkfifo", join(root, "fifo.png")]).exitCode).toBe(0);
  expect(readOwnFile(join(root, "fifo.png"), 100)).toBeUndefined();
  expect(readOwnFile(root, 100)).toBeUndefined();
  expect(readOwnFile(join(root, "none.png"), 100)).toBeUndefined();
});

describe("REL-228", () => {
  test("a second stop keeps the prompt sent while the first settled: in the transcript with its picture, without a reply, told to clients", async () => {
    const { manager, llm } = setup({ vision: true });
    llm.reply({ text: ["partial"], hang: true });
    const s = await manager.create({ cwd: root, prompt: "first", model: "m", inPlace: true, permissionMode: "bypass" });
    await llm.waitForCall(1);
    const events: unknown[] = [];
    manager.subscribe((m) => events.push(m));
    manager.abort(s.id);
    // Sent while the stop settles: it waits for the next turn, which the second stop (another client's) cancels.
    manager.prompt(s.id, "instead", [png("plan.png")]);
    manager.abort(s.id);
    expect(await settled(manager, s.id)).toBe("stopped");
    expect(llm.calls).toHaveLength(1);
    const kept = userMessages(manager, s.id).at(-1)!;
    expect(kept).toMatchObject({ text: "instead", images: [{ name: "plan.png", mimeType: "image/png" }] });
    expect(manager.snapshot(s.id).at(-1)).toMatchObject({ role: "user", text: "instead" });
    expect(events).toContainEqual(expect.objectContaining({ t: "message", id: s.id, message: expect.objectContaining({ role: "user", text: "instead" }) }));
    expect(manager.waiting(s.id)).toEqual([]);
  });
});

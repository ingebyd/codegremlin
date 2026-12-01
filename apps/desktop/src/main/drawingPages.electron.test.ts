// @vitest-environment node
// BRW-158 on real Electron: the stand (drawingPages.harness.ts, bundled here) runs a hidden app window with the built-in
// browser in a temporary GREMLIN_HOME. A drawing opened in it shows and the agent reads it (tree, console), while every
// way out the drawing tries (fetch, WebSocket, beacon, images, styles, frames, an icon, WebRTC over TURN/TCP and STUN,
// navigation, a new window) reaches none of the local listeners. An address the agent opens there goes to a new web tab;
// a web page cannot navigate to a drawing, nor the agent open one.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { BrowserActionRequest, BrowserActionResult } from "../shared/api";

const HARNESS = resolve(import.meta.dirname, "drawingPages.harness.ts");
const canRun = process.platform === "darwin" || Boolean(process.env.DISPLAY);

interface Hits {
  http: string[];
  tcp: number;
  udp: number;
}

class Stand {
  private seq = 0;
  private waiting = new Map<number, (msg: any) => void>();
  base = "";

  constructor(private readonly child: ChildProcessWithoutNullStreams) {}

  static async start(entry: string, home: string): Promise<Stand> {
    const electron = createRequire(import.meta.url)("electron") as unknown as string;
    const env: NodeJS.ProcessEnv = { ...process.env, GREMLIN_HOME: home };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
    const stand = new Stand(child);
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += String(d)));
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => {
        child.once("exit", () => fail(new Error(`the stand did not start:\n${stderr}`)));
        child.kill("SIGKILL");
      }, 30000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        fail(new Error(`the stand exited (${code}):\n${stderr}`));
      });
      createInterface({ input: child.stdout }).on("line", (line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.ready) {
          clearTimeout(timer);
          stand.base = msg.base;
          ok();
          return;
        }
        stand.waiting.get(msg.id)?.(msg);
        stand.waiting.delete(msg.id);
      });
    });
    return stand;
  }

  private send(body: Record<string, unknown>): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok) => {
      this.waiting.set(id, ok);
      this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  open(path: string): Promise<{ url: string; tabId: string }> {
    return this.send({ open: path });
  }

  async act(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<BrowserActionResult> {
    return (await this.send({ action: { action, args, tabId } })).result;
  }

  async ok(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<Record<string, any>> {
    const res = await this.act(action, args, tabId);
    if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
    return res.result as Record<string, any>;
  }

  async value(tabId: string, expression: string): Promise<any> {
    return (await this.send({ value: { tabId, expression } })).value;
  }

  async hits(): Promise<Hits> {
    return (await this.send({ hits: true })).value;
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((r) => this.child.once("exit", r));
    this.child.stdin.write(`${JSON.stringify({ id: 0, quit: true })}\n`);
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
  }
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last: ${JSON.stringify(v).slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(!canRun)("a drawing in the built-in browser on real Electron (BRW-158)", () => {
  let dir = "";
  let stand: Stand;
  let drawing: { url: string; tabId: string };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-brw158-"));
    const { build } = await import("vite");
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        ssr: HARNESS,
        outDir: join(dir, "out"),
        emptyOutDir: true,
        minify: false,
        rollupOptions: { external: ["electron", /^node:/], output: { format: "es", entryFileNames: "harness.mjs" } },
      },
    });
    stand = await Stand.start(join(dir, "out", "harness.mjs"), join(dir, "home"));
    drawing = await stand.open("index.html");
  }, 90000);

  afterAll(async () => {
    await stand?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("it shows, and the agent reads it: the tree, the text, the console", async () => {
    expect(drawing.url).toMatch(/^gremlin-drawing:\/\/drawing\/[0-9a-f-]{36}\/index\.html$/);
    await until(() => stand.value(drawing.tabId, "document.readyState"), (s) => s === "complete");
    const tabs = await stand.ok("tabs");
    expect(tabs.tabs).toMatchObject([{ id: drawing.tabId, url: drawing.url, title: "Drawing", active: true }]);
    const read = await stand.ok("read_page");
    expect(read.url).toBe(drawing.url);
    expect(read.tree).toContain('heading "Drawing"');
    expect(read.tree).toMatch(/button "Buy" \[ref_\d+\]/);
    const logs = await stand.ok("console", { onlyErrors: true });
    expect(logs.entries).toContainEqual(expect.objectContaining({ text: "drawing-error", page: drawing.url }));
    // The drawing's own load in its network log (codex round 1); what it tried outside never became a request (CSP).
    const net = await stand.ok("network", { limit: 100 });
    expect(net.entries).toContainEqual(expect.objectContaining({ url: drawing.url, status: 200, page: expect.any(String) }));
  });

  test("nothing it tries reaches the network: requests, a socket, frames, the icon, WebRTC over TCP and UDP", async () => {
    await until(() => stand.value(drawing.tabId, "window.tries && window.tries.fetch"), (v) => typeof v === "string");
    // Time for WebRTC to gather its candidates and try the TURN and STUN servers.
    await new Promise((r) => setTimeout(r, 4000));
    expect(await stand.value(drawing.tabId, "window.tries.fetch")).not.toBe("ok");
    expect(await stand.hits()).toEqual({ http: [], tcp: 0, udp: 0 });
    // No relay or reflexive candidate: neither server answered.
    const candidates = ((await stand.value(drawing.tabId, "window.candidates || []")) as string[]).join("\n");
    expect(candidates).not.toMatch(/typ (relay|srflx)/);
  });

  test("it cannot navigate, open a window or a tab; the page stays the drawing", async () => {
    await stand.value(drawing.tabId, `location.href = "${stand.base}/nav?data=secret"; true`);
    await stand.value(drawing.tabId, `window.open("${stand.base}/open?data=secret"); true`);
    await stand.value(drawing.tabId, `(() => { const a = document.createElement("a"); a.href = "${stand.base}/blank"; a.target = "_blank"; document.body.appendChild(a); a.click(); return true; })()`);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await stand.hits()).toEqual({ http: [], tcp: 0, udp: 0 });
    const tabs = await stand.ok("tabs");
    expect(tabs.tabs).toHaveLength(1);
    expect(tabs.tabs[0].url).toBe(drawing.url);
  });

  test("an address the agent opens there goes to a new web tab; the agent cannot open a drawing; a web page cannot reach one", async () => {
    expect(await stand.act("navigate", { url: drawing.url })).toMatchObject({ ok: false, error: { code: "bad_url" } });
    const nav = await stand.ok("navigate", { url: `${stand.base}/web` }, drawing.tabId);
    expect(nav.tabId).not.toBe(drawing.tabId);
    expect(nav.title).toBe("Web");
    // Every answer names the page's frames (BRW-158: the daemon trusts a loopback page only when they are local too).
    expect(nav.frames).toEqual([]);
    const read = await stand.ok("read_page", {}, nav.tabId);
    expect(read).toMatchObject({ url: `${stand.base}/web`, frames: [] });
    expect(read.pageChanged).toBeUndefined();
    const tabs = await stand.ok("tabs");
    expect(tabs.tabs.map((t: { id: string; url: string }) => [t.id, t.url])).toEqual([
      [drawing.tabId, drawing.url],
      [nav.tabId, `${stand.base}/web`],
    ]);
    // The web page tries the drawing's address: refused, it stays where it is.
    await stand.value(nav.tabId, `location.href = ${JSON.stringify(drawing.url)}; true`);
    await new Promise((r) => setTimeout(r, 800));
    expect(await stand.value(nav.tabId, "location.href")).toBe(`${stand.base}/web`);
    // A fetch from the web page to the drawing's scheme fails: the web profile has no handler for it.
    const fetched = await stand.value(nav.tabId, `fetch(${JSON.stringify(drawing.url)}).then(() => "ok", (e) => String(e))`);
    expect(fetched).not.toBe("ok");
    // Only the web tab reached the local server (its page and Chromium's look for its icon).
    expect((await stand.hits()).http.filter((u) => u !== "/favicon.ico")).toEqual(["/web"]);
  });

  test("the same drawing again: its tab loads it again, no second tab", async () => {
    const again = await stand.open("index.html");
    expect(again).toMatchObject({ url: drawing.url, tabId: drawing.tabId });
    const tabs = await stand.ok("tabs");
    expect(tabs.tabs).toHaveLength(2);
    expect(tabs.activeId).toBe(drawing.tabId);
  });
});

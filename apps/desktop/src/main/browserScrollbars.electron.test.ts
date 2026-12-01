// @vitest-environment node
// BRW-163 on real Electron: the stand (browserScrollbars.harness.ts, bundled here) runs a hidden app window with the
// built-in browser in a temporary GREMLIN_HOME. Its pages get the app's scrollbars (8 wide, the theme's thumb) in every
// frame, after each navigation and in a new tab; a switch of the theme repaints them; a page that styles its own bars
// keeps them; the DOM, the page's style sheets and the agent's read stay what the site made. A drawing gets them too.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { BrowserActionRequest, BrowserActionResult } from "../shared/api";

const HARNESS = resolve(import.meta.dirname, "browserScrollbars.harness.ts");
const canRun = process.platform === "darwin" || Boolean(process.env.DISPLAY);

/** What a page's root says of its bars: the custom bar's width, the thumb's color, and the room the bar takes. */
const PROBE = `(() => {
  const de = document.documentElement;
  return {
    width: getComputedStyle(de, "::-webkit-scrollbar").width,
    thumb: getComputedStyle(de, "::-webkit-scrollbar-thumb").backgroundColor,
    edge: getComputedStyle(de, "::-webkit-scrollbar-thumb").boxShadow,
    gutter: innerWidth - de.clientWidth,
  };
})()`;
/** The DOM and the page's own style sheets. */
const DOM = `({ html: document.documentElement.outerHTML, sheets: document.styleSheets.length, adopted: document.adoptedStyleSheets.length })`;

const DARK = { width: "8px", thumb: "rgba(255, 255, 255, 0.25)", edge: "rgba(0, 0, 0, 0.35) 0px 0px 0px 1px inset", gutter: 8 };
const LIGHT = { width: "8px", thumb: "rgba(24, 24, 27, 0.25)", edge: "rgba(255, 255, 255, 0.45) 0px 0px 0px 1px inset", gutter: 8 };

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

  send(body: Record<string, unknown>): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok) => {
      this.waiting.set(id, ok);
      this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  async tab(path: string): Promise<string> {
    return (await this.send({ tab: this.base + path })).tabId;
  }

  async value(tabId: string, expression: string, frame?: number): Promise<any> {
    return (await this.send({ value: { tabId, expression, frame } })).value;
  }

  async reference(path: string, expression: string): Promise<any> {
    return (await this.send({ reference: { url: this.base + path, expression } })).value;
  }

  async act(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<BrowserActionResult> {
    return (await this.send({ action: { action, args, tabId } })).result;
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

const sorted = (v: unknown) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
const same = (want: object) => (v: unknown) => sorted(v) === sorted(want);

describe.skipIf(!canRun)("the app's scrollbars in the built-in browser on real Electron (BRW-163)", () => {
  let dir = "";
  let stand: Stand;
  let plain = "";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-brw163-"));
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
    await stand.send({ theme: "dark" });
    plain = await stand.tab("/plain");
    await until(() => stand.value(plain, "document.title"), (t) => t === "Plain");
  }, 90000);

  afterAll(async () => {
    await stand?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("a page and every frame of it, a page's and an empty one's, get the app's bars", async () => {
    expect(await until(() => stand.value(plain, PROBE), same(DARK))).toEqual(DARK);
    expect(await until(() => stand.value(plain, PROBE, 0), same(DARK))).toEqual(DARK);
    expect(await until(() => stand.value(plain, PROBE, 1), same(DARK))).toEqual(DARK);
  });

  test("the DOM, the page's style sheets and the agent's read stay the site's", async () => {
    const dom = await stand.value(plain, DOM);
    expect(dom).toEqual(await stand.reference("/plain", DOM));
    expect(dom.sheets).toBe(0);
    const read = await stand.act("read_page", {}, plain);
    expect(read.ok).toBe(true);
    const tree = (read as unknown as { result: { tree: string } }).result.tree;
    expect(tree).toContain('heading "Plain page"');
    expect(tree).not.toMatch(/scrollbar/i);
  });

  test("after a navigation and in a new tab", async () => {
    const tab = await stand.tab("/frame");
    expect(await until(() => stand.value(tab, PROBE), same(DARK))).toEqual(DARK);
    await stand.send({ navigate: { tabId: tab, url: `${stand.base}/plain` } });
    await until(() => stand.value(tab, "document.title"), (t) => t === "Plain");
    expect(await until(() => stand.value(tab, PROBE), same(DARK))).toEqual(DARK);
  });

  test("the app's theme repaints the open pages' bars", async () => {
    await stand.send({ theme: "light" });
    expect(await until(() => stand.value(plain, PROBE), same(LIGHT))).toEqual(LIGHT);
    expect(await until(() => stand.value(plain, PROBE, 0), same(LIGHT))).toEqual(LIGHT);
    await stand.send({ theme: "dark" });
    expect(await until(() => stand.value(plain, PROBE), same(DARK))).toEqual(DARK);
  });

  test("a page that styles its own bars keeps them", async () => {
    const own = await stand.tab("/own");
    const want = { width: "20px", thumb: "rgb(200, 0, 0)", edge: DARK.edge, gutter: 20 };
    expect(await until(() => stand.value(own, PROBE), same(want))).toEqual(want);
    // Its rules in a cascade layer win too (codex round 1).
    const layered = await stand.tab("/layered");
    expect(await until(() => stand.value(layered, PROBE), same(want))).toEqual(want);
    // `scrollbar-color` of the page: Chromium draws its own bar in those colors, never the 8 wide one.
    const standard = await stand.tab("/standard");
    await until(() => stand.value(standard, "document.title"), (t) => t === "Standard");
    expect(await stand.value(standard, "getComputedStyle(document.documentElement).scrollbarColor")).toBe("rgb(200, 0, 0) rgb(0, 0, 200)");
    expect((await stand.value(standard, PROBE)).gutter).not.toBe(8);
  });

  test("a drawing gets the same bars, after each load", async () => {
    const drawing = (await stand.send({ drawing: "index.html" })) as { url: string; tabId: string };
    expect(await until(() => stand.value(drawing.tabId, PROBE), same(DARK))).toEqual(DARK);
    expect(await stand.value(drawing.tabId, "document.styleSheets.length")).toBe(0);
    // A mark of this document: gone once the drawing has loaded again (codex round 2).
    await stand.value(drawing.tabId, "window.brw163 = 1");
    await stand.send({ drawing: "index.html" });
    await until(() => stand.value(drawing.tabId, "typeof window.brw163"), (t) => t === "undefined");
    expect(await until(() => stand.value(drawing.tabId, PROBE), same(DARK))).toEqual(DARK);
  });

  // The live run's pictures (BRW163_SHOTS, a folder): a dark site in the dark theme, a white one in the light theme.
  test.runIf(Boolean(process.env.BRW163_SHOTS))("pictures of the bars", async () => {
    const out = process.env.BRW163_SHOTS!;
    const dark = await stand.tab("/dark");
    await until(() => stand.value(dark, "document.title"), (t) => t === "Dark");
    await stand.value(dark, "scrollTo(0, 600), true");
    expect((await stand.send({ shot: { tabId: dark, path: join(out, "brw163-dark-theme.png") } })).ok).toBe(true);
    await stand.send({ theme: "light" });
    await stand.value(plain, "scrollTo(0, 600), true");
    expect((await stand.send({ shot: { tabId: plain, path: join(out, "brw163-light-theme.png") } })).ok).toBe(true);
    // The other way round: the edge ring keeps the thumb visible on a page of the opposite tone.
    await stand.send({ theme: "dark" });
    expect(await until(() => stand.value(plain, PROBE), same(DARK))).toEqual(DARK);
    expect((await stand.send({ shot: { tabId: plain, path: join(out, "brw163-white-site-dark-theme.png") } })).ok).toBe(true);
    await stand.send({ theme: "light" });
    expect(await until(() => stand.value(dark, PROBE), same(LIGHT))).toEqual(LIGHT);
    expect((await stand.send({ shot: { tabId: dark, path: join(out, "brw163-dark-site-light-theme.png") } })).ok).toBe(true);
    await stand.send({ theme: "dark" });
  });
});

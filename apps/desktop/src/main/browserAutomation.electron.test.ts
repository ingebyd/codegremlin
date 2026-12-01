// @vitest-environment node
// BRW-156 on real Electron: the stand (browserAutomation.harness.ts, bundled here) runs a hidden window with the
// built-in browser in a temporary GREMLIN_HOME and a local test site; the actions go through `runWindowBrowserAction`
// as the app page's requests do. Checks the tree with refs, click, type, the refusal on password and card fields,
// keys, scroll, wait, screenshot, console, network, navigation (and its refusals and failures), stale refs, and that
// the actions of one tab run one at a time.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { BrowserActionRequest, BrowserActionResult } from "../shared/api";

const HARNESS = resolve(import.meta.dirname, "browserAutomation.harness.ts");
const canRun = process.platform === "darwin" || Boolean(process.env.DISPLAY);

type Ok = Extract<BrowserActionResult, { ok: true }>;
type Fail = Extract<BrowserActionResult, { ok: false }>;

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
    const ready = new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => {
        // Never leave an Electron behind: stopped before the failure is reported.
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
    await ready;
    return stand;
  }

  private send(body: Record<string, unknown>): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok) => {
      this.waiting.set(id, ok);
      this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  async act(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<BrowserActionResult> {
    return (await this.send({ action: { action, args, tabId } })).result;
  }

  async ok(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<Record<string, any>> {
    const res = await this.act(action, args, tabId);
    if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
    return (res as Ok).result;
  }

  async fail(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}): Promise<Fail["error"]> {
    const res = await this.act(action, args);
    if (res.ok) throw new Error(`${action} should have failed: ${JSON.stringify(res.result).slice(0, 300)}`);
    return res.error;
  }

  /** A value of the tab's page, read by main's test hook (not through the automation). */
  async value(tabId: string, expression: string): Promise<unknown> {
    return (await this.send({ value: { tabId, expression } })).value;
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

/** The line of the tree that has `text`, and its ref. */
function refIn(tree: string, text: string): string {
  const line = tree.split("\n").find((l) => l.includes(text));
  const ref = line ? /\[(ref_\d+)\]/.exec(line)?.[1] : undefined;
  if (!ref) throw new Error(`no ref on a line with ${text} in:\n${tree}`);
  return ref;
}

describe.skipIf(!canRun)("browser automation on real Electron (BRW-156)", () => {
  let dir = "";
  let stand: Stand;
  let tabId = "";

  /** Each test starts on a page of the test site of its own, whatever the tests before it left. */
  async function open(path = "/"): Promise<Record<string, any>> {
    const nav = await stand.ok("navigate", { url: `${stand.base}${path}` });
    tabId = nav.tabId;
    return nav;
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-brw156-"));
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
  }, 90000);

  afterAll(async () => {
    await stand?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("navigates and waits for the load; refuses other schemes; reports a failed load", async () => {
    const nav = await open();
    expect(nav).toMatchObject({ url: `${stand.base}/`, title: "Test page", status: 200, loading: false });
    expect((await stand.ok("tabs")).tabs).toEqual([expect.objectContaining({ id: tabId, title: "Test page", active: true })]);
    expect((await stand.fail("navigate", { url: "file:///etc/hosts" })).code).toBe("bad_url");
    expect((await stand.fail("navigate", { url: "javascript:alert(1)" })).code).toBe("bad_url");
    expect((await stand.fail("navigate", { url: "http://127.0.0.1:1/" })).code).toBe("navigation_failed");
    expect((await stand.ok("navigate", { url: `${stand.base}/nope` })).status).toBe(404);
    const back = await stand.ok("navigate", { url: `${stand.base}/` });
    expect(back.title).toBe("Test page");
  }, 60000);

  test("reads the page as a compact tree with refs, and only the interactive elements on request", async () => {
    await open();
    const page = await stand.ok("read_page");
    expect(page.tree).toContain('heading "Hello automation" level=1');
    expect(page.tree).toMatch(/link "Second page" \[ref_\d+\]/);
    expect(page.tree).toMatch(/button "Press me" \[ref_\d+\]/);
    expect(page.tree).toMatch(/textbox "Name" \[ref_\d+\]/);
    expect(page.tree).toMatch(/checkbox "Agree" \[ref_\d+\] checked/);
    expect(page.tree).toMatch(/button "Disabled one" \[ref_\d+\] disabled/);
    expect(page.truncated).toBe(false);
    // The same element keeps its ref while the page lives.
    const again = await stand.ok("read_page", { filter: "interactive" });
    expect(refIn(again.tree, "Press me")).toBe(refIn(page.tree, "Press me"));
    for (const line of again.tree.split("\n")) expect(line).toMatch(/\[ref_\d+\]/);
    const small = await stand.ok("read_page", { maxChars: 500 });
    expect(small.truncated).toBe(true);
    expect(small.tree.length).toBeLessThan(700);
    expect(small.tree).toMatch(/\[truncated: \d+ of \d+ lines not shown/);
    const text = await stand.ok("get_text");
    expect(text.text).toContain("Hello automation");
    expect(text.text).toContain("Bottom text");
  });

  test("finds by text, clicks a ref and a point; never clicks what covers the element", async () => {
    await open();
    const found = await stand.ok("find", { query: "press" });
    expect(found.matches).toBe(1);
    const ref = /\[(ref_\d+)\]/.exec(found.results)![1]!;
    const click = await stand.ok("click", { ref });
    expect(click).toMatchObject({ navigated: false, title: "Test page" });
    expect(await stand.value(tabId, "document.getElementById('out').textContent")).toBe("clicked 1");
    const box = (await stand.value(tabId, "(() => { const b = document.getElementById('press').getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()")) as number[];
    await stand.ok("click", { x: box[0], y: box[1] });
    expect(await stand.value(tabId, "document.getElementById('out').textContent")).toBe("clicked 2");
    expect((await stand.fail("click", { x: 50000, y: 10 })).code).toBe("not_visible");
    expect((await stand.fail("click", { ref: "ref_99999" })).code).toBe("unknown_ref");
    expect((await stand.fail("click", {})).code).toBe("bad_request");
    const under = /\[(ref_\d+)\]/.exec((await stand.ok("find", { query: "under" })).results)![1]!;
    const covered = await stand.fail("click", { ref: under });
    expect(covered.code).toBe("not_visible");
    expect(covered.message).toContain("covered");
    expect(await stand.value(tabId, "document.getElementById('out').textContent")).toBe("clicked 2");
  });

  test("types into a field, replaces or appends, and presses keys", async () => {
    await open();
    const tree = (await stand.ok("read_page", { filter: "interactive" })).tree;
    const name = refIn(tree, 'textbox "Name"');
    await stand.ok("type", { ref: name, text: "Alice" });
    expect(await stand.value(tabId, "document.getElementById('name').value")).toBe("Alice");
    await stand.ok("type", { ref: name, text: " B", replace: false });
    expect(await stand.value(tabId, "document.getElementById('name').value")).toBe("Alice B");
    await stand.ok("type", { ref: name, text: "Bob" });
    expect(await stand.value(tabId, "document.getElementById('name').value")).toBe("Bob");
    await stand.ok("key", { keys: "Backspace", repeat: 2 });
    expect(await stand.value(tabId, "document.getElementById('name').value")).toBe("B");
    await stand.ok("key", { keys: "x y" });
    expect(await stand.value(tabId, "document.getElementById('name').value")).toBe("Bxy");
    expect((await stand.fail("type", { ref: refIn(tree, "Press me"), text: "x" })).code).toBe("not_editable");
    await stand.ok("key", { keys: "ж" });
    expect(await stand.value(tabId, "document.getElementById('name').value")).toBe("Bxyж");
    expect((await stand.fail("key", { keys: "cmd+v" })).code).toBe("bad_request");
  });

  test("never types into a password or card field, by type or by keys", async () => {
    await open();
    const tree = (await stand.ok("read_page", { filter: "interactive" })).tree;
    const pw = refIn(tree, 'textbox "Password"');
    const card = refIn(tree, 'textbox "Card"');
    expect((await stand.fail("type", { ref: pw, text: "hunter2" })).code).toBe("sensitive_field");
    expect((await stand.fail("type", { ref: card, text: "4111111111111111" })).code).toBe("sensitive_field");
    expect((await stand.fail("type", { ref: refIn(tree, 'textbox "Code"'), text: "1234" })).code).toBe("sensitive_field");
    // Tab from the name field into the password field: the letters after it are refused there, before any goes in.
    await stand.ok("type", { ref: refIn(tree, 'textbox "Name"'), text: "N" });
    expect((await stand.fail("key", { keys: "Tab s e c r e t" })).code).toBe("sensitive_field");
    expect(await stand.value(tabId, "document.activeElement.id")).toBe("pw");
    await stand.ok("click", { ref: pw });
    expect(await stand.value(tabId, "document.activeElement.id")).toBe("pw");
    expect((await stand.fail("key", { keys: "a b c" })).code).toBe("sensitive_field");
    // Keys that put no text in stay allowed (leaving the field).
    await stand.ok("key", { keys: "Tab" });
    expect(await stand.value(tabId, "document.getElementById('pw').value")).toBe("");
    expect(await stand.value(tabId, "document.getElementById('card').value")).toBe("");
    // The focus inside a frame: what is focused there cannot be checked, so no text goes in.
    const at = (await stand.value(tabId, "(() => { const b = document.getElementById('frame').getBoundingClientRect(); return [b.x + 20, b.y + 15]; })()")) as number[];
    await stand.ok("click", { x: at[0], y: at[1] });
    expect(await stand.value(tabId, "document.activeElement.id")).toBe("frame");
    expect((await stand.fail("key", { keys: "q" })).code).toBe("sensitive_field");
    expect(await stand.value(tabId, "document.getElementById('frame').contentDocument.getElementById('inner').value")).toBe("");
  });

  test("scrolls, waits for text, captures a scaled PNG", async () => {
    await open();
    const down = await stand.ok("scroll", { direction: "down", amount: 800 });
    expect(down.scroll.y).toBeGreaterThan(0);
    const up = await stand.ok("scroll", { direction: "up", amount: 5000 });
    expect(up.scroll.y).toBe(0);
    const shot = await stand.ok("screenshot", { maxSide: 400 });
    const png = Buffer.from(shot.data, "base64");
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.readUInt32BE(16)).toBe(shot.width);
    expect(png.readUInt32BE(20)).toBe(shot.height);
    expect(Math.max(shot.width, shot.height)).toBe(400);
    // The whole view, scroll bar included: image pixels map to CSS px by `scale`.
    expect(shot.viewport).toEqual({ width: 1000, height: 700 });
    expect(shot.scale).toBeCloseTo(0.4, 5);
    // Painted, though the window is hidden: the black text of the page is in it, not one flat color.
    const image = PNG.sync.read(png);
    let dark = 0;
    for (let i = 0; i < image.data.length; i += 4) if (image.data[i]! < 100 && image.data[i + 1]! < 100 && image.data[i + 2]! < 100) dark++;
    expect(dark).toBeGreaterThan(20);

    await stand.ok("navigate", { url: `${stand.base}/late` });
    const waited = await stand.ok("wait", { text: "arrived late", timeoutMs: 5000 });
    expect(waited.waitedMs).toBeGreaterThan(0);
    expect((await stand.fail("wait", { text: "never there", timeoutMs: 300 })).code).toBe("timeout");
    expect((await stand.fail("wait", { ms: 10, text: "x" })).code).toBe("bad_request");
    expect((await stand.ok("wait", { textGone: "waiting", timeoutMs: 2000 })).waitedMs).toBeGreaterThanOrEqual(0);
  });

  test("keeps the console and the network of the tab", async () => {
    await open();
    await stand.ok("navigate", { url: `${stand.base}/nope` });
    await open();
    await stand.ok("wait", { ms: 300 });
    const all = await stand.ok("console", { limit: 50 });
    expect(all.entries.map((e: any) => e.text)).toEqual(expect.arrayContaining(["hello from page", "boom error"]));
    const errors = await stand.ok("console", { onlyErrors: true });
    expect(errors.entries.length).toBeGreaterThan(0);
    for (const e of errors.entries) expect(e.level).toBe("error");
    const api = await stand.ok("network", { urlPattern: "/api/data" });
    expect(api.entries.at(-1)).toMatchObject({ method: "GET", status: 200, url: `${stand.base}/api/data?x=1` });
    const glob = await stand.ok("network", { urlPattern: "*/nope" });
    expect(glob.entries.at(-1)).toMatchObject({ status: 404 });
  });

  test("a console entry names the frame that wrote it (BRW-164)", async () => {
    await stand.ok("navigate", { url: `${stand.base}/framelog` });
    await stand.ok("wait", { ms: 500 });
    const all = (await stand.ok("console", { limit: 50 })).entries as { text: string; page: string }[];
    expect(all.find((e) => e.text === "from the top")?.page).toBe(`${stand.base}/framelog`);
    expect(all.find((e) => e.text === "from the frame")?.page).toBe(`${stand.base.replace("127.0.0.1", "localhost")}/childlog`);
  });

  test("a ref from an earlier page is stale; a click that navigates says so", async () => {
    await open();
    const tree = (await stand.ok("read_page", { filter: "interactive" })).tree;
    const press = refIn(tree, "Press me");
    const link = refIn(tree, "Second page");
    const click = await stand.ok("click", { ref: link });
    expect(click).toMatchObject({ navigated: true, title: "Second", url: `${stand.base}/second` });
    const stale = await stand.fail("click", { ref: press });
    expect(stale.code).toBe("stale_ref");
    const back = await stand.ok("navigate", { url: "back" });
    expect(back.title).toBe("Test page");
    // Submitting a form by typing with `submit`.
    await stand.ok("navigate", { url: `${stand.base}/form` });
    const q = refIn((await stand.ok("read_page")).tree, 'textbox "Query"');
    const sent = await stand.ok("type", { ref: q, text: "hello", submit: true });
    expect(sent).toMatchObject({ navigated: true, url: `${stand.base}/second?q=hello` });
    // A click on a form's submit button (BRW-157): refused without `submit: true`, nothing sent; with it, sent.
    await stand.ok("navigate", { url: `${stand.base}/form` });
    const go = refIn((await stand.ok("read_page")).tree, 'button "Go"');
    const refused = await stand.fail("click", { ref: go });
    expect(refused.code).toBe("needs_submit");
    expect(await stand.value(tabId, "location.pathname")).toBe("/form");
    expect(await stand.ok("click", { ref: go, submit: true })).toMatchObject({ navigated: true, url: `${stand.base}/second?q=` });
    // A label of a submit button, and a script that sends the form on click: refused, the form not sent.
    await stand.ok("navigate", { url: `${stand.base}/form2` });
    const tree2 = (await stand.ok("read_page")).tree;
    const label = await stand.value(tabId, "(() => { const b = [...document.querySelectorAll('label')][0].getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()") as number[];
    expect((await stand.fail("click", { x: label[0], y: label[1] })).code).toBe("needs_submit");
    const scripted = await stand.fail("click", { ref: refIn(tree2, "Scripted send") });
    expect(scripted.code).toBe("needs_submit");
    expect(scripted.message).toContain("it was not sent");
    expect(await stand.value(tabId, "location.pathname")).toBe("/form2");
    await stand.ok("navigate", { url: `${stand.base}/second?q=` });
    // Answers without their own address name the page they came from.
    expect(await stand.ok("console")).toMatchObject({ url: `${stand.base}/second?q=`, title: "Second" });
  });

  test("runs the actions of a tab one at a time", async () => {
    await open();
    const order: string[] = [];
    const track = (name: string, p: Promise<BrowserActionResult>) => p.then((r) => (order.push(name), r));
    const results = await Promise.all([
      track("wait", stand.act("wait", { ms: 400 })),
      track("tabs", stand.act("tabs")),
      track("text", stand.act("get_text")),
    ]);
    for (const r of results) expect(r.ok).toBe(true);
    // `tabs` reads no page and answers at once; `get_text` waits for the `wait` sent before it.
    expect(order).toEqual(["tabs", "wait", "text"]);
  });
});

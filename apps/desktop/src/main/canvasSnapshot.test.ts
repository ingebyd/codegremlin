// @vitest-environment node
// REL-195 (release 0.7.0 codex review, item 7): the canvas's frame snapshots run one at a time; a job whose asker let
// go before it started is skipped, so a closed canvas's frames never hold up the next canvas's behind them.
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { canvasSnapshotter, snapshotRequests, type SnapshotAsker } from "./canvasSnapshot";
import type { ExportPage } from "./htmlExport";
import { PreviewSnapshots } from "./previewScheme";

let folder: string;
beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "gremlin-snapshot-")));
  for (const f of ["a", "b", "c"]) await writeFile(join(folder, `${f}.html`), `<p>${f}</p>`);
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

function page(loaded: Promise<void>, log: string[]): ExportPage {
  return {
    async load(url) {
      log.push(`load ${url.startsWith("gremlin-preview://")}`);
      await loaded;
    },
    run: async <T>() => true as T,
    insertCss: async () => undefined,
    resize: async () => undefined,
    capture: async (w, h) => Buffer.from(`PNG ${w}x${h}`),
    pdf: async () => Buffer.from(""),
    close: () => undefined,
  };
}

test("a queued snapshot whose frame let go is skipped: no hidden window for it", async () => {
  const log: string[] = [];
  let open!: () => void;
  const loaded = new Promise<void>((r) => (open = r));
  const created: string[] = [];
  const snapshot = canvasSnapshotter({
    folderOf: (id) => (id === "s1" ? folder : null),
    snapshots: new PreviewSnapshots(),
    createPage: async (w, h) => {
      created.push(`${w}x${h}`);
      return page(loaded, log);
    },
    timeoutMs: 1000,
  });
  let goneB = false;
  const a = snapshot("s1", "a.html", 100, 100);
  const b = snapshot("s1", "b.html", 200, 200, () => goneB);
  const c = snapshot("s1", "c.html", 300, 300, () => false);
  // The canvas of `b` closes while `a` renders.
  goneB = true;
  open();
  expect((await a).ok).toBe(true);
  expect(await b).toEqual({ ok: false, code: "canceled" });
  expect((await c).ok).toBe(true);
  expect(created).toEqual(["100x100", "300x300"]);
});

function fakeAsker(id: number) {
  const e = new EventEmitter();
  let destroyed = false;
  return Object.assign(e, {
    id,
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      e.emit("destroyed");
    },
  }) as unknown as SnapshotAsker & EventEmitter & { destroy(): void };
}

test("a page that reloads or closes cancels its asks; an old document's ask never touches a new one's of the same id (codex round 1)", () => {
  const requests = snapshotRequests();
  const page = fakeAsker(1);
  const other = fakeAsker(2);
  const old = requests.begin(page, "snapshot-1");
  const elsewhere = requests.begin(other, "snapshot-1");
  // A navigation only started (the window may block it) is not the page reloading; a committed one is (codex round 2).
  page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  page.emit("did-navigate-in-page");
  expect(old.canceled()).toBe(false);
  page.emit("did-navigate");
  expect(old.canceled()).toBe(true);
  expect(elsewhere.canceled()).toBe(false);
  // The new document starts its ids again: the old ask's end leaves the new one's cancel in place.
  const fresh = requests.begin(page, "snapshot-1");
  old.end();
  requests.cancel(page, "snapshot-1");
  expect(fresh.canceled()).toBe(true);
  // An ask with no id is still dropped with its page.
  const plain = requests.begin(other, undefined);
  other.destroy();
  expect(plain.canceled()).toBe(true);
  expect(elsewhere.canceled()).toBe(true);
});

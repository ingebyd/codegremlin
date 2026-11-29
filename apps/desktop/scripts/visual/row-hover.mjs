// @ts-check
// Row hover check (GUI-032, GUI-033): in the built stand, hovers every sidebar row with the mouse and
// focuses it from the keyboard, in both themes, on the chip tree screens with the row menu (sessions
// and chips, the open row and the others, every status). Checks that without hover or focus a row
// shows its status sign on the right and no «…», that on hover and focus «…» takes the sign's place
// in the same slot, that a row whose menu is open (screen 10) shows «…», and that no row's title,
// chip count, recap or status slot moves and no row changes its height. Prints the shift of every
// element that moved; exits 1 if any did.
//
//   pnpm --filter @code-gremlin/desktop check:row-hover
//
// Runs inside Electron: electron row-hover.mjs -- <renderer index.html>
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, nativeTheme } from "electron";

const [rendererIndex] = process.argv.slice(process.argv.indexOf("--") + 1);
if (!rendererIndex) {
  console.error("usage: electron row-hover.mjs -- <renderer index.html>");
  process.exit(2);
}
// All with the row menu: the open root session with its chips (screen 1), an open running chip (17)
// and an open stopped one (18). Between them the rows have every status.
const SCREENS = ["sidebar-row-menu", "chip-17", "chip-18"];
const STATUSES = ["queued", "running", "waiting", "done", "error", "stopped"];
/** The row «profiles» with its menu open and no forced hover (screen 10 without `forceHoverId`). */
const MENU_SCREEN = "sidebar-menu-open";
const MENU_ROW = "profiles";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.commandLine.appendSwitch("lang", "ru");
app.dock?.hide();
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** @param {BrowserWindow} win @param {string} hash @param {string} expect */
async function open(win, hash, expect) {
  await win.loadURL(`${pathToFileURL(rendererIndex).href}#/stand${hash}`);
  for (const end = Date.now() + 10000; ; ) {
    if ((await win.webContents.executeJavaScript("document.body.dataset.standReady ?? ''")) === expect) return;
    if (Date.now() > end) throw new Error(`stand screen ${expect} did not become ready`);
    await sleep(50);
  }
}

// Boxes of every row and of its title, chip count, status sign (it keeps its box while «…» covers
// it), «…» slot and recap line text.
const SNAPSHOT = `(() => {
  const out = {};
  const box = (key, el) => { if (!el) return; const b = el.getBoundingClientRect(); out[key] = [b.left, b.top, b.height]; };
  for (const row of document.querySelectorAll('[data-session-id]')) {
    const id = row.dataset.sessionId;
    const sign = row.querySelector('[data-status]');
    box(id + ' row', row);
    box(id + ' title', row.querySelector('[data-row-title]'));
    box(id + ' count', row.querySelector('[data-row-count]'));
    box(id + ' status', sign);
    box(id + ' slot', sign?.parentElement);
    box(id + ' recap', row.lastElementChild?.querySelector('span'));
  }
  return out;
})()`;

/**
 * What a row shows in its slot: "sign", "more" or something else ("both", "none"), and whether «…»
 * stands over the sign (same slot, sign on the right of the title).
 */
const slotOf = (/** @type {string} */ row) => `(() => {
  const row = ${row};
  const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity !== '0';
  const sign = row.querySelector('[data-status]');
  const more = row.querySelector('button[aria-haspopup="menu"]');
  const title = row.querySelector('[data-row-title]').getBoundingClientRect();
  const s = sign.getBoundingClientRect();
  const shows = shown(sign) && !shown(more) ? 'sign' : shown(more) && !shown(sign) ? 'more' : shown(sign) ? 'both' : 'none';
  const right = s.left >= title.right && sign.parentElement === more?.parentElement;
  let over = true;
  if (shown(more)) {
    const m = more.getBoundingClientRect();
    // Same slot: centers within half a pixel («…» 20 at -1 in the 17 px line, the sign 16 in its middle).
    over = Math.abs((m.left + m.right) / 2 - (s.left + s.right) / 2) <= 0.5 && Math.abs((m.top + m.bottom) / 2 - (s.top + s.bottom) / 2) <= 0.5;
  }
  return { shows, right, over, status: sign.dataset.status };
})()`;

/** @param {Record<string, number[]>} a @param {Record<string, number[]>} b */
function moved(a, b) {
  const out = [];
  for (const [key, [x, y, h]] of Object.entries(a)) {
    const [x2, y2, h2] = b[key] ?? [NaN, NaN, NaN];
    if (x2 !== x || y2 !== y || h2 !== h) out.push(`${key}: dx ${x2 - x}, dy ${y2 - y}, dh ${h2 - h}`);
  }
  return out;
}

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({ width: 1441, height: 901, useContentSize: true, show: false, webPreferences: { contextIsolation: true, sandbox: true } });
  const dbg = win.webContents.debugger;
  dbg.attach("1.3");
  const js = (/** @type {string} */ code) => win.webContents.executeJavaScript(code);
  const mouse = (/** @type {number} */ x, /** @type {number} */ y) => dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const away = async () => {
    await mouse(1200, 880);
    await sleep(60);
  };
  let failures = 0;
  let cases = 0;
  /** @type {Set<string>} */
  const statuses = new Set();
  for (const theme of /** @type {const} */ (["dark", "light"])) {
    nativeTheme.themeSource = theme;
    for (const screen of SCREENS) {
      await open(win, "", "index");
      await open(win, `/${screen}`, screen);
      await away();
      /** @type {Array<[string, boolean, boolean]>} */
      const rows = await js(`[...document.querySelectorAll('[data-session-id]')].map(r => [r.dataset.sessionId, r.hasAttribute('data-chip'), !!r.querySelector('[aria-current]')])`);
      // Both screens give closed sessions and chips; screen 1 the open session, screen 17 the open chip.
      for (const [chip, active] of [[false, false], [true, false], [screen.startsWith("chip-"), true]]) {
        if (!rows.some((r) => r[1] === chip && r[2] === active)) throw new Error(`${theme} ${screen}: no ${active ? "open" : "closed"} ${chip ? "chip" : "session"} row`);
      }
      const base = await js(SNAPSHOT);
      for (const [id, chip, active] of rows) {
        const name = `${theme} ${screen} ${id}${chip ? " (chip)" : ""}${active ? " (open)" : ""}`;
        const row = `document.querySelector('[data-session-id="${id}"]')`;
        // Hover: the pointer over the title line.
        const [x, y] = base[`${id} row`];
        const idle = await js(slotOf(row));
        statuses.add(idle.status);
        if (idle.shows !== "sign" || !idle.right) throw new Error(`${name}: without hover or focus the slot shows ${idle.shows}, sign on the right ${idle.right}`);
        await mouse(x + 60, y + 10);
        await sleep(60);
        const hover = await js(slotOf(row));
        const hovered = (await js(`${row}.matches(':hover')`)) && hover.shows === "more" && hover.over;
        const onHover = moved(base, await js(SNAPSHOT));
        await away();
        // Keyboard focus: a key press puts Chromium in keyboard modality, then the row's button gets focus.
        await dbg.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
        await dbg.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
        await js(`${row}.querySelector('button[aria-label]').focus()`);
        await sleep(60);
        const focus = await js(slotOf(row));
        const focused = (await js(`${row}.querySelector('button[aria-label]').matches(':focus-visible')`)) && focus.shows === "more" && focus.over;
        const onFocus = moved(base, await js(SNAPSHOT));
        await js("document.activeElement?.blur()");
        await sleep(60);
        if (!hovered || !focused) throw new Error(`${name}: «…» not in place of the sign (hover ${JSON.stringify(hover)}, focus ${JSON.stringify(focus)})`);
        for (const [what, list] of /** @type {const} */ ([["hover", onHover], ["focus", onFocus]])) {
          cases++;
          if (list.length === 0) continue;
          failures++;
          console.log(`MOVED ${name} on ${what}:\n  ${list.join("\n  ")}`);
        }
      }
    }
    // The open menu: its row shows «…» with the pointer away (no forced hover on that screen).
    await open(win, "", "index");
    await open(win, `/${MENU_SCREEN}`, MENU_SCREEN);
    await away();
    const menu = await js(slotOf(`document.querySelector('[data-session-id="${MENU_ROW}"]')`));
    if (menu.shows !== "more" || !menu.over) throw new Error(`${theme} ${MENU_SCREEN} ${MENU_ROW}: open menu, slot ${JSON.stringify(menu)}`);
    cases++;
  }
  const missing = STATUSES.filter((x) => !statuses.has(x));
  if (missing.length) throw new Error(`no row with status ${missing.join(", ")}`);
  console.log(`${cases} cases (hover and keyboard focus per row, the open menu), statuses ${[...statuses].join(", ")}, ${failures} with a shift`);
  win.destroy();
  return failures;
}

main().then(
  (failures) => app.exit(failures ? 1 : 0),
  (err) => {
    console.error(err instanceof Error ? err.stack : err);
    app.exit(1);
  },
);

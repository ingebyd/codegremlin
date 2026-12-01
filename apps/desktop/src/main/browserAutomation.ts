// Automation of a built-in browser tab (BRW-156, docs/prd/browser.md, SPEC «Встроенный браузер»): what the agent does
// on a page, through the DevTools protocol of the tab's `webContents.debugger`. Main only: the debugger, the page's
// nodes and the isolated world the scripts run in never reach the app page or the browser tab's page; the app page
// sends a `BrowserActionRequest` and gets plain JSON back (`browserIpc.ts`).
//
// Made for small models: `read_page` is a compact accessibility tree, one line per node, with `ref_N` handles on the
// elements to act on, cut at a character limit with a mark. A ref lives until the next navigation of the tab; one from
// an earlier page is reported as stale. Actions on one tab run one at a time. Electron is behind small interfaces, so
// the logic is unit-tested with fakes (browserAutomation.test.ts) and end to end on real Electron
// (browserAutomation.electron.test.ts).
import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserActionErrorCode } from "../shared/api";

/** The action a protocol call belongs to: a call of an action whose time ran out is refused. */
const actionScope = new AsyncLocalStorage<number>();
/** The object group of an action's handles on the page, released when it ends. */
const OBJECT_GROUP = "gremlin-action";

type Listener = (...args: any[]) => void;

/** The part of `webContents.debugger` the automation uses. */
export interface DebuggerLike {
  attach(protocolVersion?: string): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: "detach", listener: (event: unknown, reason: string) => void): unknown;
}

/** The part of `NativeImage` a screenshot uses. */
export interface ImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number; quality?: "good" | "better" | "best" }): ImageLike;
  toPNG(): Buffer;
}

/** The part of a browser tab's `WebContents` the automation uses. */
export interface AutomationContents {
  readonly id: number;
  readonly debugger: DebuggerLike;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
  capturePage(rect?: undefined, options?: { stayHidden?: boolean }): Promise<ImageLike>;
  setBackgroundThrottling(allowed: boolean): void;
  /** Electron's main frame (BRW-158: the addresses of the page's frames); absent in fakes. */
  readonly mainFrame?: FrameLike | null;
}

/** The part of `WebFrameMain` the automation reads. */
export interface FrameLike {
  readonly url: string;
  readonly framesInSubtree?: readonly FrameLike[];
}

/** Frame addresses an answer names at most; past it, a marker that is no address (the daemon then trusts nothing). */
const MAX_FRAME_URLS = 50;

/** A failed action: its code and a short English message for the model. */
export class ActionError extends Error {
  constructor(
    readonly code: BrowserActionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// --- Limits -------------------------------------------------------------------------------------------------------

export const LIMITS = {
  /** `read_page`: default and largest `maxChars`. */
  treeChars: 12000,
  treeCharsMax: 60000,
  /** `get_text`. */
  textChars: 12000,
  textCharsMax: 60000,
  /** A name or value in a tree line. */
  nameChars: 120,
  /** `find`: default and largest number of matches. */
  findMatches: 20,
  findMatchesMax: 100,
  /** `type`: the longest text. */
  typeChars: 10000,
  /** `screenshot`: default and bounds of the longest side, px. */
  screenshotSide: 1280,
  screenshotSideMin: 200,
  screenshotSideMax: 2000,
  /** `console` and `network`: kept per tab, default and largest answered. */
  logKept: 500,
  logAnswer: 50,
  logAnswerMax: 500,
  /** A console message's text. */
  consoleChars: 500,
  /** A network entry's address in an answer, and as kept. */
  urlChars: 300,
  urlKeptChars: 2048,
  /** `navigate`: default and longest wait for the load, ms. */
  loadMs: 30000,
  loadMsMax: 60000,
  /** `wait`: the longest pause and the default and longest wait for a condition, ms. */
  waitMsMax: 30000,
  waitConditionMs: 10000,
  /** After a click, a key or a submit: how long a load it started is waited for, ms. */
  settleLoadMs: 10000,
  /** `scroll`: default distance, px. */
  scrollPx: 600,
  /** Any action as a whole, ms: the tab's queue moves on after it. */
  actionMs: 90000,
} as const;

// --- The accessibility tree -----------------------------------------------------------------------------------------

/** A node of `Accessibility.getFullAXTree`, as far as it is read. */
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: { name: string; value?: { value?: unknown } }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** Roles the agent acts on: each gets a `ref`. */
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "option",
  "listbox",
  "treeitem",
  "PopUpButton",
  "ToggleButton",
  "DisclosureTriangle",
]);

/** Roles that only hold others: not a line of their own, their children take their place. */
const TRANSPARENT_ROLES: ReadonlySet<string> = new Set(["generic", "none", "presentation", "GenericContainer", "Section", "paragraph", "LabelText", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "Pre", "Div", "Unknown"]);

/** Roles never shown. */
const SKIPPED_ROLES: ReadonlySet<string> = new Set(["InlineTextBox", "LineBreak"]);

const TEXT_ROLE = "StaticText";

/** Boolean states worth a word; `false` ones are left out. */
const FLAG_STATES = ["disabled", "required", "readonly", "selected", "focused", "modal", "multiselectable"] as const;

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}

/** One line of text, at most `max` chars, with `…` when cut. */
export function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

function roleOf(node: AXNode): string {
  return str(node.role?.value);
}

/** Whether the agent acts on the node: an interactive role, or anything focusable but the page itself. */
export function isInteractive(node: AXNode): boolean {
  if (node.ignored || node.backendDOMNodeId === undefined) return false;
  const role = roleOf(node);
  if (INTERACTIVE_ROLES.has(role)) return true;
  return prop(node, "focusable") === true && role !== "RootWebArea" && role !== "WebArea" && role !== "Iframe";
}

/** The states of a node as words: `disabled`, `checked`, `expanded`, `level=2`, … */
function states(node: AXNode): string[] {
  const out: string[] = [];
  const checked = str(prop(node, "checked"));
  if (checked === "true") out.push("checked");
  else if (checked === "mixed") out.push("checked=mixed");
  else if (checked === "false") out.push("unchecked");
  const pressed = str(prop(node, "pressed"));
  if (pressed === "true") out.push("pressed");
  else if (pressed === "mixed") out.push("pressed=mixed");
  const expanded = prop(node, "expanded");
  if (expanded === true) out.push("expanded");
  else if (expanded === false) out.push("collapsed");
  for (const flag of FLAG_STATES) if (prop(node, flag) === true) out.push(flag);
  const invalid = str(prop(node, "invalid"));
  if (invalid && invalid !== "false") out.push("invalid");
  const level = prop(node, "level");
  if (typeof level === "number") out.push(`level=${level}`);
  return out;
}

/** The next ref number of all tabs: a ref of one tab never names an element of another. */
let nextRef = 1;

/** Hands out `ref_N`: one per element for as long as the page lives, never the same number twice in the app's run. */
export class RefTable {
  private byNode = new Map<number, string>();
  private byRef = new Map<string, number>();
  /** The first number of the current page: a smaller one is from an earlier page (or another tab). */
  private pageStart = nextRef;

  /** The ref of an element (its backend DOM node id), made on the first ask. */
  refFor(backendNodeId: number): string {
    let ref = this.byNode.get(backendNodeId);
    if (!ref) {
      ref = `ref_${nextRef++}`;
      this.byNode.set(backendNodeId, ref);
      this.byRef.set(ref, backendNodeId);
    }
    return ref;
  }

  /** The element of a ref, or why there is none. */
  resolve(ref: string): number {
    const m = /^ref_(\d+)$/.exec(ref.trim());
    if (!m) throw new ActionError("bad_request", `"${clip(ref, 40)}" is not a ref; refs look like ref_12`);
    const node = this.byRef.get(`ref_${m[1]}`);
    if (node !== undefined) return node;
    const n = Number(m[1]);
    if (n < this.pageStart) throw new ActionError("stale_ref", `${ref} is from an earlier page (or another tab); read the page again`);
    throw new ActionError("unknown_ref", `${ref} was not given for this page; read the page or use find`);
  }

  /** A navigation: every ref given so far goes stale. */
  reset(): void {
    this.byNode.clear();
    this.byRef.clear();
    this.pageStart = nextRef;
  }

  get size(): number {
    return this.byRef.size;
  }
}

export interface TreeOptions {
  /** Only the elements with a ref, one per line, no nesting. */
  interactiveOnly?: boolean;
  maxChars?: number;
}

export interface TreeText {
  text: string;
  /** How many lines have a ref. */
  refs: number;
  truncated: boolean;
}

/** The node's line without indentation: `button "Send" [ref_3] disabled`. */
function nodeLine(node: AXNode, refs: RefTable): { line: string; ref: string | null } {
  const role = roleOf(node);
  const name = clip(str(node.name?.value), LIMITS.nameChars);
  const ref = isInteractive(node) ? refs.refFor(node.backendDOMNodeId!) : null;
  const parts = [role === TEXT_ROLE ? "text" : role || "node"];
  if (name) parts.push(JSON.stringify(name));
  if (ref) parts.push(`[${ref}]`);
  const value = clip(str(node.value?.value), LIMITS.nameChars);
  if (value && value !== name) parts.push(`value=${JSON.stringify(value)}`);
  parts.push(...states(node));
  return { line: parts.join(" "), ref };
}

/**
 * The compact text of `Accessibility.getFullAXTree`: one line per node that says something (a role with a name, an
 * element to act on, text), nested by two spaces; containers without a name give their place to their children; a
 * text that only repeats its parent's name is left out. Cut at `maxChars` with a mark that says what was left.
 */
export function formatTree(nodes: AXNode[], refs: RefTable, options: TreeOptions = {}): TreeText {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const lines: Line[] = [];
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId)) ?? nodes[0];
  if (!root) return { text: "", refs: 0, truncated: false };
  const seen = new Set<string>();

  const walk = (node: AXNode, depth: number, parentName: string): void => {
    if (seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    const role = roleOf(node);
    const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((n): n is AXNode => n !== undefined);
    if (SKIPPED_ROLES.has(role)) return;
    const name = clip(str(node.name?.value), LIMITS.nameChars);
    const interactive = isInteractive(node);
    let shown = false;
    if (!node.ignored && role !== "RootWebArea" && role !== "WebArea") {
      if (role === TEXT_ROLE) {
        shown = name !== "" && !options.interactiveOnly && !(parentName && parentName.includes(name));
      } else if (options.interactiveOnly) {
        shown = interactive;
      } else {
        shown = interactive || (!TRANSPARENT_ROLES.has(role) && (name !== "" || children.length > 0)) || (TRANSPARENT_ROLES.has(role) && name !== "" && role !== "paragraph");
      }
    }
    if (shown) {
      const { line, ref } = nodeLine(node, refs);
      lines.push({ text: `${options.interactiveOnly ? "" : "  ".repeat(depth)}- ${line}`, ref: ref !== null });
    }
    if (role === TEXT_ROLE) return;
    const nextDepth = shown ? depth + 1 : depth;
    let nextName = shown || name ? name : parentName;
    // A label's text that names the field inside it says nothing more than the field's line.
    if (role === "LabelText") nextName = [nextName, ...children.filter(isInteractive).map((c) => str(c.name?.value))].join("\n");
    for (const child of children) walk(child, nextDepth, nextName);
  };
  walk(root, 0, "");

  return cutLines(lines, options.maxChars ?? LIMITS.treeChars, 'read with filter "interactive" or use find');
}

interface Line {
  text: string;
  /** Whether the line carries a ref. */
  ref: boolean;
}

/** Whole lines up to `maxChars`, a mark for the rest; `refs` counts only the refs in the lines kept. */
function cutLines(lines: Line[], maxChars: number, hint: string): TreeText {
  let used = 0;
  let n = 0;
  for (; n < lines.length; n++) {
    const len = lines[n]!.text.length + 1;
    if (used + len > maxChars) break;
    used += len;
  }
  const kept = lines.slice(0, n);
  const refs = kept.filter((l) => l.ref).length;
  const text = kept.map((l) => l.text);
  if (n === lines.length) return { text: text.join("\n"), refs, truncated: false };
  text.push(`[truncated: ${lines.length - n} of ${lines.length} lines not shown; ${hint}]`);
  return { text: text.join("\n"), refs, truncated: true };
}

/** Nodes whose name or value has the query (case-insensitive), or whose role is it; text that only repeats a match's name is dropped. */
export function findNodes(nodes: AXNode[], query: string, refs: RefTable, limit: number): { text: string; matches: number } {
  const q = query.trim().toLowerCase();
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const out: string[] = [];
  let total = 0;
  for (const node of nodes) {
    if (node.ignored || node.backendDOMNodeId === undefined) continue;
    const role = roleOf(node);
    if (SKIPPED_ROLES.has(role) || role === "RootWebArea" || role === "WebArea") continue;
    const name = str(node.name?.value).toLowerCase();
    const value = str(node.value?.value).toLowerCase();
    if (!name.includes(q) && !value.includes(q) && role.toLowerCase() !== q) continue;
    if (role === TEXT_ROLE || TRANSPARENT_ROLES.has(role)) {
      // The text of a link or a button that matched already (or will): the element is the match.
      let parent = node.parentId ? byId.get(node.parentId) : undefined;
      while (parent && parent.ignored) parent = parent.parentId ? byId.get(parent.parentId) : undefined;
      if (parent && str(parent.name?.value).toLowerCase().includes(q)) continue;
    }
    total++;
    if (out.length >= limit) continue;
    // A match is something to act on: it gets a ref even when it is only text.
    const { line, ref } = nodeLine(node, refs);
    const withRef = ref ? line : `${line} [${refs.refFor(node.backendDOMNodeId)}]`;
    out.push(`- ${withRef}`);
  }
  if (total > out.length) out.push(`[${total - out.length} more matches not shown; make the query more precise]`);
  return { text: out.join("\n"), matches: total };
}

// --- Keys -----------------------------------------------------------------------------------------------------------

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyDef> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

/** CDP modifier bits. */
const MODIFIERS: Record<string, number> = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8 };

/** Editing commands macOS needs spelled out (key events alone do not run them). Not the clipboard's: see `CLIPBOARD_KEYS`. */
const MAC_COMMANDS: Record<string, string> = { a: "selectAll", z: "undo" };

/** With ctrl or meta: copy, cut, paste. Refused: the user's clipboard is theirs, a page never gets it from the agent. */
const CLIPBOARD_KEYS = new Set(["c", "x", "v"]);

export interface KeyPress {
  def: KeyDef;
  modifiers: number;
  /** Whether it puts text into the page (a printable key without ctrl or meta). */
  printable: boolean;
  commands: string[];
}

/** One character (any letter of any script, a digit, a sign) as a key; not a control character. */
function charKey(ch: string): KeyDef | null {
  if (Array.from(ch).length !== 1 || /\p{C}/u.test(ch)) return null;
  const upper = ch.toUpperCase();
  if (/^[a-z]$/i.test(ch)) return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: ch };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
  return { key: ch, code: "", keyCode: 0, text: ch };
}

/** `"ctrl+a Tab Enter"`: presses in order, each a key with optional modifiers joined by `+`. */
export function parseKeys(keys: string, mac = process.platform === "darwin"): KeyPress[] {
  const out: KeyPress[] = [];
  for (const combo of keys.trim().split(/\s+/)) {
    if (!combo) continue;
    // A lone "+" is the key itself.
    const parts = combo === "+" ? ["+"] : combo.split("+").filter((p) => p !== "");
    let modifiers = 0;
    let def: KeyDef | null = null;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const lower = part.toLowerCase();
      if (i < parts.length - 1) {
        const bit = MODIFIERS[lower];
        if (bit === undefined) throw new ActionError("bad_request", `unknown modifier "${clip(part, 20)}" in "${clip(combo, 40)}"`);
        modifiers |= bit;
        continue;
      }
      def = NAMED_KEYS[lower] ?? charKey(part);
      if (!def) throw new ActionError("bad_request", `unknown key "${clip(part, 20)}"; use names like Enter, Tab, Escape, ArrowDown or one character`);
    }
    if (!def) throw new ActionError("bad_request", `no key in "${clip(combo, 40)}"`);
    if (modifiers & (2 | 4) && def.text && CLIPBOARD_KEYS.has(def.text.toLowerCase())) {
      throw new ActionError("bad_request", `"${clip(combo, 40)}" uses the user's clipboard; the agent does not copy, cut or paste (type the text instead)`);
    }
    if (modifiers & 8 && def.text && Array.from(def.text).length === 1 && def.text.toUpperCase() !== def.text) def = { ...def, key: def.key.toUpperCase(), text: def.text.toUpperCase() };
    const commandKey = mac && modifiers === 4 && def.text ? MAC_COMMANDS[def.text.toLowerCase()] : undefined;
    const printable = def.text !== undefined && def.text !== "\r" && (modifiers & (2 | 4)) === 0;
    out.push({ def, modifiers, printable, commands: commandKey ? [commandKey] : [] });
  }
  if (out.length === 0) throw new ActionError("bad_request", "keys is empty");
  if (out.length > 50) throw new ActionError("bad_request", "at most 50 key presses at once");
  return out;
}

// --- Scripts of the isolated world ---------------------------------------------------------------------------------

/**
 * Whether an element takes a password, a one-time code or payment card data (by type, `autocomplete` and its name,
 * id, label or placeholder). Runs on the element (`this`) in the isolated world.
 */
export const SENSITIVE_FIELD_FN = `function () {
  const el = this;
  if (!el || el.nodeType !== 1) return false;
  if (el.tagName === "INPUT" && String(el.type).toLowerCase() === "password") return true;
  const attr = (n) => String(el.getAttribute(n) || "").toLowerCase();
  if (/\\b(current-password|new-password|one-time-code|cc-[a-z-]+)\\b/.test(attr("autocomplete"))) return true;
  const words = [el.getAttribute("name"), el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title")];
  for (const label of el.labels || []) words.push(label.textContent);
  for (const id of String(el.getAttribute("aria-labelledby") || "").split(/\\s+/)) {
    const target = id && el.ownerDocument.getElementById(id);
    if (target) words.push(target.textContent);
  }
  // "pinCode", "card_number", "exp-date" become words: "pin code", "card number", "exp date".
  const hint = " " + words.map((w) => String(w || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, " ")).join(" ") + " ";
  return /passw|passcode|пароль|\\bpin\\b| пин |\\bcvv|\\bcvc|\\bcsc\\b|\\bcvn\\b|card ?(number|num|no)\\b|номер карты|\\bcc ?(num|number|exp)|security ?code|expir|\\bexp ?(date|month|year|mm|yy)\\b|\\bmm ?yy\\b|срок действия|\\botp\\b|one ?time ?(code|password)/.test(hint);
}`;

/** Why the element takes no text, or "" when it does. Runs on the element (`this`). */
const EDITABLE_FN = `function () {
  const el = this;
  if (!el || el.nodeType !== 1) return "not an element";
  if (el.isContentEditable) return "";
  if (el.tagName === "TEXTAREA") return el.disabled ? "disabled" : el.readOnly ? "read-only" : "";
  if (el.tagName === "INPUT") {
    const noText = ["checkbox", "radio", "button", "submit", "reset", "file", "hidden", "image", "range", "color"];
    if (noText.includes(String(el.type).toLowerCase())) return "an input of type " + el.type;
    return el.disabled ? "disabled" : el.readOnly ? "read-only" : "";
  }
  return "a " + el.tagName.toLowerCase() + " element";
}`;

/**
 * Whether a left click on the element sends a form (BRW-157): it is, or is inside, a submit button of a form (a
 * `button` of type submit, the default, or an `input` of type submit or image, with a form). Runs on the element.
 */
const SUBMITS_FN = `function () {
  let el = this;
  if (el && el.nodeType !== 1) el = el.parentElement;
  const submits = (b) => {
    if (!b || b.disabled) return false;
    const type = String(b.type || "").toLowerCase();
    if (b.tagName === "BUTTON") return type === "submit" && !!b.form;
    if (b.tagName === "INPUT") return (type === "submit" || type === "image") && !!b.form;
    return false;
  };
  for (let at = el; at; ) {
    if (submits(at.closest ? at.closest("button, input") : null)) return true;
    // A label activates its control, which need not be its ancestor or descendant.
    const label = at.closest ? at.closest("label") : null;
    if (label && submits(label.control)) return true;
    const root = at.getRootNode ? at.getRootNode() : null;
    at = root && root.host ? root.host : null;
  }
  return false;
}`;

/** Whether the element is a frame (its content is another document: nothing in it can be checked from here). */
const IN_FRAME_FN = `function () { const t = this && this.tagName; return t === "IFRAME" || t === "FRAME" || t === "OBJECT" || t === "EMBED"; }`;

/**
 * While a click that may not send a form runs (BRW-157): any \`submit\` event is stopped before the page sees it, and
 * noted. The guard lives in the isolated world; the DOM events are the page's. Each guard carries the action's token, so
 * the cleanup of one action (also after its time ran out, BRW-164) removes its own guard only.
 */
const submitGuardOn = (token: string) => `(() => {
  const w = window;
  if (w.__gremlinSubmitGuard) w.removeEventListener("submit", w.__gremlinSubmitGuard, true);
  w.__gremlinSubmitBlocked = false;
  w.__gremlinSubmitToken = ${JSON.stringify(token)};
  w.__gremlinSubmitGuard = (e) => { e.preventDefault(); e.stopImmediatePropagation(); w.__gremlinSubmitBlocked = true; };
  w.addEventListener("submit", w.__gremlinSubmitGuard, true);
  return true;
})()`;
const submitGuardOff = (token: string) => `(() => {
  const w = window;
  if (w.__gremlinSubmitToken !== ${JSON.stringify(token)}) return false;
  if (w.__gremlinSubmitGuard) w.removeEventListener("submit", w.__gremlinSubmitGuard, true);
  w.__gremlinSubmitGuard = undefined;
  w.__gremlinSubmitToken = undefined;
  return w.__gremlinSubmitBlocked === true;
})()`;

/** Selects what the field holds (so typing replaces it), or puts the caret at its end. Runs on the element. */
const SELECT_FN = `function (replace) {
  const el = this;
  if (typeof el.select === "function" && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
    if (replace) el.select();
    else {
      const n = String(el.value).length;
      try { el.setSelectionRange(n, n); } catch { if (n > 0) return "noappend"; }
    }
    return String(el.value).length > 0;
  }
  const range = document.createRange();
  range.selectNodeContents(el);
  if (!replace) range.collapse(false);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  return (el.textContent || "").length > 0;
}`;

/**
 * Why printable keys must not go to the focused element (a sensitive field, or a frame: what is focused inside it
 * cannot be told, and payment forms live in frames), or "". Runs on the focused element (`this`).
 */
const KEY_TARGET_FN = `function () {
  const el = this;
  if (!el || el.nodeType !== 1) return "";
  if (["IFRAME", "FRAME", "OBJECT", "EMBED"].includes(el.tagName)) return "frame";
  return (${SENSITIVE_FIELD_FN}).call(el) ? "sensitive" : "";
}`;

/** Whether the element (`this`) holds the focus (or, editable, holds the focused node). */
const HAS_FOCUS_FN = `function () {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  return a === this || (this.isContentEditable === true && this.contains(a));
}`;

/** Whether the node given lies in the element (`this`; a text node stands for its element), through shadow roots. */
const CONTAINS_FN = `function (hit) {
  const target = this.nodeType === 3 ? this.parentElement : this;
  for (let n = hit; n; n = n.parentNode || n.host) if (n === target) return true;
  return false;
}`;

/** The focused element, through shadow roots (iframes keep their own focus). */
const ACTIVE_ELEMENT = `(() => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; return el; })()`;

/** The page's main text: the `main` element when it holds at least half of the body's text, else the whole body. */
const MAIN_TEXT = `(() => {
  const body = document.body ? document.body.innerText || "" : "";
  const main = document.querySelector("main, [role=main]");
  const text = main ? main.innerText || "" : "";
  return text.trim().length > 0 && text.trim().length >= body.trim().length / 2 ? text : body;
})()`;

const SCROLL_STATE = `({ x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight })`;

// --- The automation of one tab ------------------------------------------------------------------------------------

export interface ConsoleEntry {
  level: "log" | "info" | "warning" | "error" | "debug";
  text: string;
  source: string;
  line: number;
  time: number;
  /** The tab's address when the entry came (BRW-158): the daemon trusts a loopback page's logs only if each is its own. */
  page: string;
}

export interface NetworkEntry {
  method: string;
  url: string;
  status: number | null;
  type: string;
  error: string | null;
  fromCache: boolean;
  time: number;
  /** The tab's address when the request ended (BRW-158), as `ConsoleEntry.page`. */
  page: string;
}

/** What `session.webRequest.onCompleted` and `onErrorOccurred` say about a request. */
export interface RequestDetails {
  method: string;
  url: string;
  resourceType: string;
  statusCode?: number;
  error?: string;
  fromCache?: boolean;
  timestamp: number;
  /** The frame that made the request (BRW-158), when Electron says. */
  frameUrl?: string;
}

const CONSOLE_LEVELS: Record<string, ConsoleEntry["level"]> = { verbose: "debug", debug: "debug", info: "info", log: "log", warning: "warning", warn: "warning", error: "error" };
/** Electron's old numeric levels of `console-message`. */
const CONSOLE_LEVEL_NUMBERS: ConsoleEntry["level"][] = ["debug", "info", "warning", "error"];

/** How the tab is steered outside the debugger (the browser does the loads: BRW-154 rules stay in one place). */
export interface TabSteering {
  /** Loads an http(s) address; false when the browser refused it. */
  load(url: string): boolean;
  back(): boolean;
  forward(): boolean;
}

const HIGHLIGHT = { contentColor: { r: 255, g: 140, b: 0, a: 0.25 }, borderColor: { r: 255, g: 120, b: 0, a: 0.95 }, showInfo: false };
const HIGHLIGHT_MS = 700;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface Point {
  x: number;
  y: number;
}

/** The automation of one browser tab: its debugger, refs, console and network log, and the queue of its actions. */
export class TabAutomation {
  readonly refs = new RefTable();
  private readonly consoleLog: ConsoleEntry[] = [];
  private readonly networkLog: NetworkEntry[] = [];
  private consoleDropped = 0;
  private networkDropped = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private world: { frameId: string; contextId: number } | null = null;
  /** Grows with every navigation of the main frame (a click that navigated, a stale ref). */
  private navigations = 0;
  /** Grows with every navigation of a subframe (BRW-158, `fresh`). */
  private frameNavigations = 0;
  private mainStatus: number | null = null;
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Grows when the page's process dies. */
  private crashes = 0;
  private actionSeq = 0;
  /** The action that may talk to the page now (0: none). */
  private current = 0;
  /** The document the running action may send input to (BRW-164), if it is bound to one. */
  private currentDoc: string | undefined;
  /** What an action left on the page that must go even if its time runs out (BRW-164), by action. */
  private readonly cleanups = new Map<number, (() => Promise<unknown>)[]>();

  constructor(
    private readonly wc: AutomationContents,
    /** The time limit of one action (tests make it short). */
    private readonly actionMs: number = LIMITS.actionMs,
  ) {
    wc.on("console-message", (...args: any[]) => this.onConsole(args));
    wc.on("did-navigate", () => this.onNavigated());
    // A frame of the page loaded another document (BRW-158): a read under way may hold that frame's old content.
    wc.on("did-frame-navigate", (_e: unknown, _url: unknown, _code: unknown, _status: unknown, isMainFrame: unknown) => {
      if (isMainFrame !== true) this.frameNavigations++;
    });
    wc.on("render-process-gone", () => {
      this.crashes++;
      this.onNavigated();
    });
    wc.on("destroyed", () => {
      this.closed = true;
    });
    wc.debugger.on("detach", () => {
      this.world = null;
    });
  }

  /**
   * Runs `fn` after the tab's earlier actions; one action at a time, each with a time limit. `doc`: the document it may
   * act on (BRW-164); each input it sends is refused (`page_changed`) once the tab shows another.
   */
  run<T>(fn: () => Promise<T>, doc?: string): Promise<T> {
    // The time limit counts from the ask: an action that waited its time in the queue never runs.
    const deadline = Date.now() + this.actionMs;
    const next = this.queue.then(() => this.timed(fn, deadline, doc));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async timed<T>(fn: () => Promise<T>, deadline: number, doc?: string): Promise<T> {
    const left = deadline - Date.now();
    if (left <= 0) throw new ActionError("timeout", `the action waited longer than ${this.actionMs / 1000} s behind others and did not run`);
    const id = ++this.actionSeq;
    this.current = id;
    this.currentDoc = doc;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_r, reject) => {
      timer = setTimeout(() => {
        // The action is over for its caller: whatever it still has in flight may not click, type or submit later.
        this.current = 0;
        // What it left on the page goes now, outside its scope (its own protocol calls are refused from here on).
        for (const c of this.cleanups.get(id) ?? []) void c().catch(() => undefined);
        reject(new ActionError("timeout", `the action took longer than ${this.actionMs / 1000} s`));
      }, left);
    });
    try {
      this.alive();
      // A tab the user does not look at (another tab of the panel, a hidden or covered window) is throttled: its
      // renderer answers the protocol late, paints no frames, and input and captures wait for ever. Awake while acting.
      this.wc.setBackgroundThrottling(false);
      return await Promise.race([actionScope.run(id, fn), limit]);
    } finally {
      clearTimeout(timer);
      this.current = 0;
      this.currentDoc = undefined;
      this.cleanups.delete(id);
      if (!this.closed && !this.wc.isDestroyed()) {
        this.wc.setBackgroundThrottling(true);
        // The handles the action took on the page's nodes: a long-lived page would keep removed nodes alive.
        if (this.wc.debugger.isAttached()) void this.wc.debugger.sendCommand("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => undefined);
      }
    }
  }

  // --- Logs, kept from the tab's start ---

  /** A request of this tab ended (`session.webRequest`, routed here by `webContentsId`). */
  recordRequest(d: RequestDetails): void {
    if (d.resourceType === "mainFrame" && d.statusCode !== undefined) this.mainStatus = d.statusCode;
    this.networkLog.push({
      method: d.method,
      url: d.url.length > LIMITS.urlKeptChars ? d.url.slice(0, LIMITS.urlKeptChars) : d.url,
      status: d.statusCode ?? null,
      type: d.resourceType,
      error: d.error ?? null,
      fromCache: d.fromCache === true,
      time: Math.round(d.timestamp),
      // Where it came from: the document itself for a main-frame load, else the frame that asked ("" when unknown).
      page: clip(d.resourceType === "mainFrame" ? d.url : (d.frameUrl ?? ""), LIMITS.urlChars),
    });
    if (this.networkLog.length > LIMITS.logKept) {
      this.networkLog.shift();
      this.networkDropped++;
    }
  }

  private onConsole(args: any[]): void {
    // Electron 35+: one event object with the details, and (deprecated, still passed in 45) the old positional ones;
    // older: (event, level, message, line, sourceId). The details win whenever they are there (BRW-164).
    const first = args[0] ?? {};
    let level: ConsoleEntry["level"];
    let text: string;
    let line: number;
    let source: string;
    // The frame that logged it: the daemon trusts a log only by where it came from, so a frame that cannot be named
    // (gone, an old Electron without it) leaves the source unknown (""), never the tab's page (BRW-164).
    let frameUrl = "";
    try {
      const url = first.frame?.url;
      if (typeof url === "string") frameUrl = url;
    } catch {
      // a frame already gone: its source is unknown
    }
    if (typeof first.message === "string") {
      level = CONSOLE_LEVELS[str(first.level)] ?? (typeof args[1] === "number" ? (CONSOLE_LEVEL_NUMBERS[args[1]] ?? "log") : "log");
      text = first.message;
      line = Number(first.lineNumber) || 0;
      source = str(first.sourceId);
    } else {
      level = typeof args[1] === "number" ? (CONSOLE_LEVEL_NUMBERS[args[1]] ?? "log") : "log";
      text = str(args[2]);
      line = Number(args[3]) || 0;
      source = str(args[4]);
    }
    this.consoleLog.push({ level, text: text.length > LIMITS.consoleChars ? `${text.slice(0, LIMITS.consoleChars - 1)}…` : text, source: clip(source, LIMITS.urlChars), line, time: Date.now(), page: clip(frameUrl, LIMITS.urlChars) });
    if (this.consoleLog.length > LIMITS.logKept) {
      this.consoleLog.shift();
      this.consoleDropped++;
    }
  }

  /**
   * The document the tab shows now (BRW-164): changes with each navigation to another document (of the page or of any
   * of its frames), a reload and a crash.
   * A request bound to one (`doc`) does not act on another.
   */
  docId(): string {
    // A frame's document counts too (codex round 1): a click may land in a frame that loaded another page.
    return `${this.navigations}.${this.frameNavigations}.${this.crashes}`;
  }

  private onNavigated(): void {
    this.navigations++;
    this.refs.reset();
    this.world = null;
  }

  // --- The debugger ---

  private alive(): void {
    if (this.closed || this.wc.isDestroyed()) throw new ActionError("tab_closed", "the tab is closed");
  }

  /** Runs `fn` when the current action's time runs out (it is the action's own job otherwise). */
  private onActionEnd(fn: () => Promise<unknown>): void {
    const id = actionScope.getStore();
    if (id === undefined) return;
    const list = this.cleanups.get(id) ?? [];
    list.push(fn);
    this.cleanups.set(id, list);
  }

  /** An action whose time ran out is stopped at its next protocol call. */
  private stillRunning(): void {
    const id = actionScope.getStore();
    if (id !== undefined && id !== this.current) throw new ActionError("timeout", "the action was stopped: its time ran out");
  }

  private async cdp(method: string, params?: Record<string, unknown>): Promise<any> {
    this.alive();
    this.stillRunning();
    const dbg = this.wc.debugger;
    if (!dbg.isAttached()) {
      try {
        dbg.attach("1.3");
      } catch (err) {
        throw new ActionError("failed", `cannot control the tab: ${errText(err)}`);
      }
      this.world = null;
      // No `Runtime.enable` or `Page.enable`: pages can notice them; the isolated world needs neither.
      await dbg.sendCommand("DOM.enable");
      await dbg.sendCommand("Overlay.enable");
    }
    const crashes = this.crashes;
    // Right before sending, after any attach (codex round 2): the action still runs, and input of an action bound to a
    // document goes nowhere else (BRW-164).
    this.stillRunning();
    if (method.startsWith("Input.") && actionScope.getStore() !== undefined && this.currentDoc !== undefined && this.docId() !== this.currentDoc) {
      throw new ActionError("page_changed", "the tab shows another page than the one the user approved; no more input was sent");
    }
    try {
      const res = await dbg.sendCommand(method, params);
      this.stillRunning();
      return res;
    } catch (err) {
      if (this.closed || this.wc.isDestroyed()) throw new ActionError("tab_closed", "the tab closed during the action");
      if (this.crashes !== crashes) throw new ActionError("tab_closed", "the page crashed during the action");
      throw err;
    }
  }

  /** An execution context of our own on the page: the page's scripts never see it, nor can they change what it reads. */
  private async isolatedWorld(): Promise<number> {
    if (this.world) return this.world.contextId;
    const tree = await this.cdp("Page.getFrameTree");
    const frameId = str(tree?.frameTree?.frame?.id);
    const made = await this.cdp("Page.createIsolatedWorld", { frameId, worldName: "gremlin-automation", grantUniveralAccess: false });
    this.world = { frameId, contextId: made.executionContextId };
    return made.executionContextId;
  }

  /** Evaluates an expression in the isolated world, by value. */
  private async evaluate<T>(expression: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const contextId = await this.isolatedWorld();
      try {
        const res = await this.cdp("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true });
        if (res.exceptionDetails) throw new ActionError("failed", `script error: ${clip(str(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text), 200)}`);
        return res.result?.value as T;
      } catch (err) {
        // The world went with a navigation or a reload: make it again once.
        if (attempt === 0 && !(err instanceof ActionError) && /context/i.test(errText(err))) {
          this.world = null;
          continue;
        }
        throw err;
      }
    }
  }

  /** The element of a ref as an object of the isolated world. */
  private async objectOf(backendNodeId: number, ref: string): Promise<string> {
    const contextId = await this.isolatedWorld();
    try {
      const res = await this.cdp("DOM.resolveNode", { backendNodeId, executionContextId: contextId, objectGroup: OBJECT_GROUP });
      const objectId = str(res?.object?.objectId);
      if (!objectId) throw new Error("no object");
      const connected = await this.call<boolean>(objectId, "function () { return this.isConnected; }");
      if (!connected) throw new Error("detached");
      return objectId;
    } catch (err) {
      if (err instanceof ActionError) throw err;
      throw new ActionError("unknown_ref", `the element of ${ref} is no longer on the page; read the page again`);
    }
  }

  private async call<T>(objectId: string, fn: string, args: unknown[] = []): Promise<T> {
    const res = await this.cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true });
    if (res.exceptionDetails) throw new ActionError("failed", `script error: ${clip(str(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text), 200)}`);
    return res.result?.value as T;
  }

  private async axTree(): Promise<AXNode[]> {
    const res = await this.cdp("Accessibility.getFullAXTree");
    return Array.isArray(res?.nodes) ? (res.nodes as AXNode[]) : [];
  }

  private async viewport(): Promise<{ width: number; height: number }> {
    const m = await this.cdp("Page.getLayoutMetrics");
    const v = m?.cssLayoutViewport ?? m?.layoutViewport ?? {};
    return { width: Number(v.clientWidth) || 0, height: Number(v.clientHeight) || 0 };
  }

  private page(): { url: string; title: string; frames?: string[] } {
    const out: { url: string; title: string; frames?: string[] } = { url: this.wc.getURL(), title: this.wc.getTitle() };
    const frames = this.frameUrls();
    if (frames) out.frames = frames;
    return out;
  }

  /**
   * The distinct addresses of the page's frames other than the main one (BRW-158): a page on this machine with a frame
   * from elsewhere still taints the session. Undefined when Electron gives no frames (fakes).
   */
  private frameUrls(): string[] | undefined {
    let main: FrameLike | null | undefined;
    try {
      main = this.wc.isDestroyed() ? null : this.wc.mainFrame;
    } catch {
      return ["(unknown)"];
    }
    if (!main?.framesInSubtree) return undefined;
    const urls = new Set<string>();
    for (const f of main.framesInSubtree) {
      if (f === main) continue;
      urls.add(clip(String(f.url ?? ""), LIMITS.urlChars));
      if (urls.size > MAX_FRAME_URLS) return [...urls].slice(0, MAX_FRAME_URLS).concat("(more frames)");
    }
    return [...urls];
  }

  /** Shows the user what the agent acts on: Chromium's own highlight (not in the page's DOM), gone after a moment. */
  private async highlight(target: { backendNodeId: number } | Point): Promise<void> {
    try {
      if ("backendNodeId" in target) await this.cdp("Overlay.highlightNode", { backendNodeId: target.backendNodeId, highlightConfig: HIGHLIGHT });
      else await this.cdp("Overlay.highlightRect", { x: Math.round(target.x - 10), y: Math.round(target.y - 10), width: 20, height: 20, color: HIGHLIGHT.contentColor, outlineColor: HIGHLIGHT.borderColor });
    } catch {
      return;
    }
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      if (!this.closed && !this.wc.isDestroyed() && this.wc.debugger.isAttached()) void this.wc.debugger.sendCommand("Overlay.hideHighlight").catch(() => undefined);
    }, HIGHLIGHT_MS);
  }

  /**
   * Waits for a load `start` begins: until the main frame stops loading (an error of the main frame is kept), an
   * in-page navigation, or `timeoutMs`. Nothing loading shortly after the start counts as done.
   */
  private waitForLoad(start: () => void, timeoutMs: number): Promise<{ error: string | null; aborted: boolean; timedOut: boolean }> {
    return new Promise((resolve) => {
      let error: string | null = null;
      let aborted = false;
      let started = false;
      let finished = false;
      const began = Date.now();
      const onStart = () => {
        started = true;
      };
      const onFail = (_e: unknown, code: number, description: string, _url: string, isMainFrame: boolean) => {
        if (!isMainFrame) return;
        if (code === -3) aborted = true;
        else error = description || `ERR_${code}`;
      };
      const onStop = () => finish(false);
      const onInPage = (_e: unknown, _url: string, isMainFrame: boolean) => {
        if (isMainFrame && !this.wc.isLoading()) finish(false);
      };
      const onGone = () => finish(false);
      const poll = setInterval(() => {
        if (this.closed || this.wc.isDestroyed()) finish(false);
        else if (!started && !this.wc.isLoading() && Date.now() - began > 400) finish(false);
      }, 100);
      const timer = setTimeout(() => finish(true), timeoutMs);
      const finish = (timedOut: boolean) => {
        if (finished) return;
        finished = true;
        clearInterval(poll);
        clearTimeout(timer);
        this.wc.removeListener("did-start-loading", onStart);
        this.wc.removeListener("did-fail-load", onFail);
        this.wc.removeListener("did-stop-loading", onStop);
        this.wc.removeListener("did-navigate-in-page", onInPage);
        this.wc.removeListener("destroyed", onGone);
        resolve({ error, aborted, timedOut });
      };
      this.wc.on("did-start-loading", onStart);
      this.wc.on("did-fail-load", onFail);
      this.wc.on("did-stop-loading", onStop);
      this.wc.on("did-navigate-in-page", onInPage);
      this.wc.on("destroyed", onGone);
      try {
        start();
        if (this.wc.isLoading()) started = true;
      } catch {
        finish(false);
      }
    });
  }

  /** Where the page is before an action that may navigate (for `settle`). */
  private mark(): { navigations: number; crashes: number } {
    return { navigations: this.navigations, crashes: this.crashes };
  }

  /** After an action that may navigate: a load it started is waited for; says whether the page changed. */
  private async settle(before: { navigations: number; crashes: number }): Promise<Record<string, unknown>> {
    await sleep(150);
    if (!this.closed && !this.wc.isDestroyed() && this.wc.isLoading()) await this.waitForLoad(() => undefined, LIMITS.settleLoadMs);
    if (this.closed || this.wc.isDestroyed()) throw new ActionError("tab_closed", "the tab closed during the action");
    if (this.crashes !== before.crashes) throw new ActionError("tab_closed", "the page crashed during the action");
    return { ...this.page(), navigated: this.navigations !== before.navigations };
  }

  // --- Actions ---

  async navigate(url: string, steer: TabSteering, timeoutMs: number): Promise<Record<string, unknown>> {
    this.mainStatus = null;
    let refused = false;
    const before = this.navigations;
    const { error, aborted, timedOut } = await this.waitForLoad(() => {
      const ok = url === "back" ? steer.back() : url === "forward" ? steer.forward() : steer.load(url);
      if (!ok) refused = true;
    }, timeoutMs);
    if (refused) {
      if (url === "back" || url === "forward") throw new ActionError("bad_request", `there is no page to go ${url} to`);
      throw new ActionError("bad_url", "only http(s) addresses open in the browser");
    }
    if (error) throw new ActionError("navigation_failed", `the page did not load: ${error}`);
    // Stopped (by the user, or replaced by another load) before any page opened: not a success.
    if (aborted && this.navigations === before) throw new ActionError("navigation_failed", "the load was stopped before the page opened (ERR_ABORTED)");
    return { ...this.page(), status: this.mainStatus, loading: timedOut };
  }

  /**
   * `r` with `pageChanged: true` when the tab committed another document since `before` (BRW-158): what was read may be
   * the old document's while the address is the new one's, so the daemon never takes it for a page on this machine.
   */
  private fresh(before: number, r: Record<string, unknown>): Record<string, unknown> {
    return this.navigations + this.frameNavigations === before ? r : { ...r, pageChanged: true };
  }

  async readPage(options: TreeOptions): Promise<Record<string, unknown>> {
    const before = this.navigations + this.frameNavigations;
    const tree = formatTree(await this.axTree(), this.refs, options);
    return this.fresh(before, { ...this.page(), tree: tree.text, refs: tree.refs, truncated: tree.truncated });
  }

  async getText(maxChars: number): Promise<Record<string, unknown>> {
    const before = this.navigations + this.frameNavigations;
    const raw = (await this.evaluate<string>(MAIN_TEXT)) ?? "";
    const text = raw.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const truncated = text.length > maxChars;
    return this.fresh(before, { ...this.page(), text: truncated ? `${text.slice(0, maxChars)}\n[truncated: ${text.length - maxChars} more chars]` : text, truncated });
  }

  async find(query: string, limit: number): Promise<Record<string, unknown>> {
    const before = this.navigations + this.frameNavigations;
    const found = findNodes(await this.axTree(), query, this.refs, limit);
    return this.fresh(before, { ...this.page(), matches: found.matches, results: found.text });
  }

  /**
   * The point to click on an element: its box scrolled into view, the middle of its first quad with an area inside
   * the viewport, and the element itself there (not a dialog, a header or anything else over it).
   */
  private async pointOf(backendNodeId: number, ref: string): Promise<Point> {
    const objectId = await this.objectOf(backendNodeId, ref);
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);
    let quads: number[][] = [];
    try {
      quads = ((await this.cdp("DOM.getContentQuads", { backendNodeId }))?.quads ?? []) as number[][];
    } catch {
      quads = [];
    }
    const vp = await this.viewport();
    let covered = false;
    for (const q of quads) {
      if (q.length < 8 || quadArea(q) < 1) continue;
      // The middle of the part of the box inside the viewport (a large fixed box may never fit whole).
      const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
      const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
      const left = Math.max(0, Math.min(...xs));
      const right = Math.min(vp.width, Math.max(...xs));
      const top = Math.max(0, Math.min(...ys));
      const bottom = Math.min(vp.height, Math.max(...ys));
      if (right - left < 1 || bottom - top < 1) continue;
      const x = (left + right) / 2;
      const y = (top + bottom) / 2;
      if (await this.hits(objectId, { x, y })) return { x, y };
      covered = true;
    }
    if (covered) throw new ActionError("not_visible", `the element of ${ref} is covered by another element (a dialog or a bar?); close it or scroll`);
    throw new ActionError("not_visible", `the element of ${ref} has no visible box on the page`);
  }

  /** Whether a click at `p` lands on the element (or inside it). */
  /** The element at a point of the viewport in the isolated world, or null. */
  private async objectAt(p: Point): Promise<string | null> {
    const hit = (await this.cdp("DOM.getNodeForLocation", { x: Math.floor(p.x), y: Math.floor(p.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false }).catch(() => null))?.backendNodeId;
    if (typeof hit !== "number") return null;
    const contextId = await this.isolatedWorld();
    const res = await this.cdp("DOM.resolveNode", { backendNodeId: hit, executionContextId: contextId, objectGroup: OBJECT_GROUP }).catch(() => null);
    return str(res?.object?.objectId) || null;
  }

  private async hits(objectId: string, p: Point): Promise<boolean> {
    let hit: number | undefined;
    try {
      hit = (await this.cdp("DOM.getNodeForLocation", { x: Math.floor(p.x), y: Math.floor(p.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false }))?.backendNodeId;
    } catch (err) {
      if (err instanceof ActionError) throw err;
      return false;
    }
    if (hit === undefined) return false;
    const contextId = await this.isolatedWorld();
    const res = await this.cdp("DOM.resolveNode", { backendNodeId: hit, executionContextId: contextId, objectGroup: OBJECT_GROUP }).catch(() => null);
    const hitId = str(res?.object?.objectId);
    if (!hitId) return false;
    const call = await this.cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: CONTAINS_FN, arguments: [{ objectId: hitId }], returnByValue: true });
    return call?.result?.value === true;
  }

  /**
   * Waits for the page to paint a frame. Chromium drops input that comes before a new page's first paint, and a page
   * nobody looks at paints only once it is awake: input sent at once would be lost now and then.
   */
  private async painted(): Promise<void> {
    try {
      await this.evaluate("new Promise((r) => { const t = setTimeout(r, 1000); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); })");
    } catch (err) {
      if (err instanceof ActionError && (err.code === "tab_closed" || err.code === "timeout")) throw err;
    }
  }

  /** Moves the mouse there and clicks; `stillThere` (after the move: hover may open a menu over it) may stop it. */
  private async mouseClick(p: Point, button: "left" | "right" | "middle", clickCount: number, stillThere?: () => Promise<void>, beforePress?: () => Promise<void>): Promise<void> {
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await stillThere?.();
    for (let i = 1; i <= clickCount; i++) {
      await beforePress?.();
      await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button, clickCount: i });
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, clickCount: i });
    }
  }

  /**
   * `submit`: the click may send a form (the user agreed, BRW-157). Without it a left click on a form's submit button
   * is refused (`needs_submit`) and nothing is clicked.
   */
  async click(target: { ref: string } | Point, button: "left" | "right" | "middle", clickCount: number, submit = true): Promise<Record<string, unknown>> {
    const before = this.mark();
    await this.painted();
    let point: Point;
    let stillThere: (() => Promise<void>) | undefined;
    if ("ref" in target) {
      const ref = target.ref;
      const node = this.refs.resolve(ref);
      point = await this.pointOf(node, ref);
      const at = point;
      stillThere = async () => {
        if (!(await this.hits(await this.objectOf(node, ref), at))) {
          throw new ActionError("not_visible", `the element of ${ref} got covered when the mouse moved onto it (a hover menu?); read the page again`);
        }
      };
      await this.highlight({ backendNodeId: node });
    } else {
      const vp = await this.viewport();
      if (target.x < 0 || target.y < 0 || target.x >= vp.width || target.y >= vp.height) {
        throw new ActionError("not_visible", `(${target.x}, ${target.y}) is outside the viewport of ${vp.width}x${vp.height} CSS px`);
      }
      point = target;
    }
    const what = "ref" in target ? target.ref : "the point";
    const refuse = () => new ActionError("needs_submit", `${what} is a submit button: the click sends a form; call again with submit: true (the user is asked first)`);
    // What gets the press is what is under the point when it goes down (a hover may have put a button there): checked
    // then, before each press; an element that cannot be checked is not clicked.
    const notSubmit = async () => {
      const objectId = await this.objectAt(point);
      if (!objectId) throw new ActionError("not_visible", `nothing to check under ${what}; read the page again`);
      if (await this.call<boolean>(objectId, SUBMITS_FN)) throw refuse();
      // Inside a frame nothing can be checked (and the guard is the page's only): the user decides.
      if (await this.call<boolean>(objectId, IN_FRAME_FN)) {
        throw new ActionError("needs_submit", `${what} is inside a frame, where a click may send a form unseen; call again with submit: true (the user is asked first)`);
      }
    };
    const guarded = !submit && button === "left";
    if (guarded) {
      if ("ref" in target && (await this.call<boolean>(await this.objectOf(this.refs.resolve(target.ref), target.ref), SUBMITS_FN))) throw refuse();
      await notSubmit();
    }
    if (!("ref" in target)) await this.highlight(point);
    if (!guarded) {
      await this.mouseClick(point, button, clickCount, stillThere);
      return this.settle(before);
    }
    // Whatever the page makes of the click (a script's requestSubmit, a label of another form's button), a form is not
    // sent: the guard stops the submit event. Its removal runs once, outside the action's scope, so it still goes when
    // the action's time runs out (BRW-164); registered before the guard goes in, whose answer may come after the limit.
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    let off: Promise<boolean> | null = null;
    const removeGuard = () => (off ??= actionScope.exit(() => this.evaluate<boolean>(submitGuardOff(token))).catch(() => false));
    this.onActionEnd(removeGuard);
    let blocked = false;
    try {
      await this.evaluate<boolean>(submitGuardOn(token));
      await this.mouseClick(point, button, clickCount, stillThere, notSubmit);
    } finally {
      blocked = await removeGuard();
    }
    if (blocked) throw new ActionError("needs_submit", `the click on ${what} tried to send a form; it was not sent. Call again with submit: true (the user is asked first)`);
    return this.settle(before);
  }

  async type(ref: string, text: string, replace: boolean, submit: boolean): Promise<Record<string, unknown>> {
    const node = this.refs.resolve(ref);
    const objectId = await this.objectOf(node, ref);
    if (await this.call<boolean>(objectId, SENSITIVE_FIELD_FN)) {
      throw new ActionError("sensitive_field", `${ref} is a password, one-time code or payment field; the agent never types there, the user does`);
    }
    const why = await this.call<string>(objectId, EDITABLE_FN);
    if (why) throw new ActionError("not_editable", `${ref} takes no text (${why}); use click or key`);
    const before = this.mark();
    await this.painted();
    await this.cdp("DOM.focus", { backendNodeId: node });
    await this.highlight({ backendNodeId: node });
    const hadText = await this.call<boolean | "noappend">(objectId, SELECT_FN, [replace]);
    if (hadText === "noappend") throw new ActionError("bad_request", `${ref} cannot be appended to (no caret in this kind of field); type the whole value with replace`);
    // Input goes where the focus is: a page that moved it (on focus, on select) would get the text elsewhere.
    if (!(await this.call<boolean>(objectId, HAS_FOCUS_FN))) {
      throw new ActionError("failed", `the page moved the focus away from ${ref}; nothing was typed`);
    }
    // Focus and select handlers may have changed the field itself (into a password field, a read-only one): again.
    if (await this.call<boolean>(objectId, SENSITIVE_FIELD_FN)) {
      throw new ActionError("sensitive_field", `${ref} became a password, one-time code or payment field; nothing was typed`);
    }
    const whyNow = await this.call<string>(objectId, EDITABLE_FN);
    if (whyNow) throw new ActionError("not_editable", `${ref} takes no text now (${whyNow}); nothing was typed`);
    if (text) await this.cdp("Input.insertText", { text });
    else if (replace && hadText) await this.pressKeys(parseKeys("Backspace"));
    if (submit) await this.pressKeys(parseKeys("Enter"));
    return this.settle(before);
  }

  /** Why printable keys must not go where the focus is now, or "". */
  private async keyTargetRefused(): Promise<string> {
    const contextId = await this.isolatedWorld();
    const res = await this.cdp("Runtime.evaluate", { expression: ACTIVE_ELEMENT, contextId, objectGroup: OBJECT_GROUP });
    const objectId = str(res?.result?.objectId);
    if (!objectId) return "";
    const why = (await this.call<string>(objectId, KEY_TARGET_FN)) ?? "";
    if (why) return why;
    // A closed shadow root hides what is focused inside it from any script: the protocol sees it, so refuse.
    const described = await this.cdp("DOM.describeNode", { objectId, depth: 1, pierce: true }).catch(() => null);
    const roots = (described?.node?.shadowRoots ?? []) as { shadowRootType?: string }[];
    return roots.some((r) => r.shadowRootType === "closed") ? "closed" : "";
  }

  private async pressKeys(presses: KeyPress[]): Promise<void> {
    for (const p of presses) {
      const base = { modifiers: p.modifiers, key: p.def.key, code: p.def.code, windowsVirtualKeyCode: p.def.keyCode, nativeVirtualKeyCode: p.def.keyCode };
      const text = p.printable || p.def.text === "\r" ? p.def.text : undefined;
      await this.cdp("Input.dispatchKeyEvent", { ...base, type: text ? "keyDown" : "rawKeyDown", text, unmodifiedText: text, commands: p.commands.length ? p.commands : undefined });
      await this.cdp("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    }
  }

  async key(keys: string, repeat: number): Promise<Record<string, unknown>> {
    const presses = parseKeys(keys);
    const all: KeyPress[] = [];
    for (let i = 0; i < repeat; i++) all.push(...presses);
    if (all.length > 100) throw new ActionError("bad_request", "at most 100 key presses at once");
    const before = this.mark();
    await this.painted();
    for (const press of all) {
      // Checked before every key that puts text in: an earlier Tab may have moved the focus into a protected field.
      if (press.printable) {
        const refused = await this.keyTargetRefused();
        if (refused === "sensitive") {
          throw new ActionError("sensitive_field", "the focused field takes a password, one-time code or payment data; the agent never types there, the user does");
        }
        if (refused) {
          throw new ActionError("sensitive_field", "the focus is inside a frame or a closed component the agent cannot check (payment forms live there); the agent does not type there");
        }
      }
      await this.pressKeys([press]);
    }
    return this.settle(before);
  }

  async scroll(args: { ref?: string; direction: "up" | "down" | "left" | "right"; amount: number; at?: Point }): Promise<Record<string, unknown>> {
    if (args.ref) {
      const node = this.refs.resolve(args.ref);
      await this.objectOf(node, args.ref);
      await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: node });
    } else {
      const vp = await this.viewport();
      await this.painted();
      const at = args.at ?? { x: Math.floor(vp.width / 2), y: Math.floor(vp.height / 2) };
      if (at.x < 0 || at.y < 0 || at.x >= vp.width || at.y >= vp.height) throw new ActionError("not_visible", `(${at.x}, ${at.y}) is outside the viewport`);
      const d = args.amount;
      const deltaX = args.direction === "left" ? -d : args.direction === "right" ? d : 0;
      const deltaY = args.direction === "up" ? -d : args.direction === "down" ? d : 0;
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX, deltaY });
    }
    await sleep(200);
    // The page and its frames, as the other actions give them (BRW-164): without them the daemon counts it as foreign.
    // Read after the geometry, and marked when a document changed meanwhile (codex round 1).
    const before = this.navigations + this.frameNavigations;
    const scroll = await this.evaluate<Record<string, number>>(SCROLL_STATE);
    return this.fresh(before, { ...this.page(), scroll });
  }

  async wait(args: { ms?: number; text?: string; textGone?: string; load?: boolean; timeoutMs: number }): Promise<Record<string, unknown>> {
    const began = Date.now();
    if (args.ms !== undefined) {
      await sleep(args.ms);
      return { ...this.page(), waitedMs: Date.now() - began };
    }
    if (args.load) {
      if (this.wc.isLoading()) {
        const { timedOut } = await this.waitForLoad(() => undefined, args.timeoutMs);
        if (timedOut) throw new ActionError("timeout", `the page still loads after ${args.timeoutMs} ms`);
      }
      return { ...this.page(), waitedMs: Date.now() - began };
    }
    const want = (args.text ?? args.textGone ?? "").toLowerCase();
    const gone = args.textGone !== undefined;
    for (;;) {
      let body: string | null = null;
      const left = args.timeoutMs - (Date.now() - began);
      try {
        // A busy page may answer late: the condition's own time limit holds whatever the look does.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), Math.max(0, left))));
        const look = this.evaluate<string>("document.body ? document.body.innerText : ''").then((t) => (t ?? "").toLowerCase());
        look.catch(() => undefined);
        body = await Promise.race([look, late]).finally(() => clearTimeout(timer));
      } catch (err) {
        // A navigation between two looks: look again (a look that failed proves nothing either way).
        if (err instanceof ActionError && (err.code === "tab_closed" || err.code === "timeout")) throw err;
      }
      if (body !== null && body.includes(want) !== gone) return { ...this.page(), waitedMs: Date.now() - began };
      if (Date.now() - began >= args.timeoutMs) {
        throw new ActionError("timeout", `"${clip(want, 60)}" ${gone ? "is still on" : "did not appear on"} the page after ${args.timeoutMs} ms`);
      }
      await sleep(200);
    }
  }

  async screenshot(maxSide: number): Promise<Record<string, unknown>> {
    const before = this.navigations + this.frameNavigations;
    // The capture is the whole view, scroll bars included: the window's inner size, not the layout's client size.
    const inner = await this.evaluate<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })");
    const vp = { width: Number(inner?.width) || 0, height: Number(inner?.height) || 0 };
    // `stayHidden`: a tab the user does not look at (another tab of the panel) is painted for the capture too.
    const image = await this.wc.capturePage(undefined, { stayHidden: true });
    if (image.isEmpty() || vp.width <= 0 || vp.height <= 0) throw new ActionError("failed", "the page has nothing painted to capture");
    // Not larger than the viewport in CSS px (then a pixel is a CSS px for `click`), nor than the limit.
    const fit = Math.min(1, maxSide / Math.max(vp.width, vp.height));
    const width = Math.max(1, Math.round(vp.width * fit));
    const height = Math.max(1, Math.round(vp.height * fit));
    const size = image.getSize();
    const out = size.width === width && size.height === height ? image : image.resize({ width, height, quality: "good" });
    return this.fresh(before, { ...this.page(), mimeType: "image/png", data: out.toPNG().toString("base64"), width, height, scale: width / vp.width, viewport: vp });
  }

  console(limit: number, onlyErrors: boolean): Record<string, unknown> {
    const list = onlyErrors ? this.consoleLog.filter((e) => e.level === "error") : this.consoleLog;
    return { entries: list.slice(-limit), total: list.length, dropped: this.consoleDropped };
  }

  network(limit: number, urlPattern: string | undefined): Record<string, unknown> {
    const match = urlPattern ? patternMatcher(urlPattern) : null;
    const list = match ? this.networkLog.filter((e) => match(e.url)) : this.networkLog;
    return { entries: list.slice(-limit).map((e) => ({ ...e, url: clip(e.url, LIMITS.urlChars) })), total: list.length, dropped: this.networkDropped };
  }
}

/** The area of a quad (x1, y1, ... x4, y4), px². */
function quadArea(q: number[]): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    sum += q[i * 2]! * q[j * 2 + 1]! - q[j * 2]! * q[i * 2 + 1]!;
  }
  return Math.abs(sum) / 2;
}

/** A URL filter: `*` is any run of characters, anything else a case-insensitive substring. */
export function patternMatcher(pattern: string): (url: string) => boolean {
  // The pieces between stars, found in order: linear, no regular expression to backtrack in main.
  const pieces = pattern.toLowerCase().split("*").filter((p) => p !== "");
  return (url) => {
    const u = url.toLowerCase();
    let at = 0;
    for (const piece of pieces) {
      const found = u.indexOf(piece, at);
      if (found < 0) return false;
      at = found + piece.length;
    }
    return true;
  };
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

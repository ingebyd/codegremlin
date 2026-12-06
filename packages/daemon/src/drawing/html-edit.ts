// Point edits of an HTML drawing (CNV-170, SPEC «Рисование»): the pure part of `design_edit`, `design_insert` and
// `design_remove`. The page is parsed with htmlparser2 into elements that know where they sit in the source; an edit
// is a few splices of the source text at those places, so every byte outside them stays as it was.
//
// Selectors are a small subset of CSS that small models write reliably: a type (`h1`, `*`), `#id`, `.class`,
// `[attr]`, `[attr=value]` (also `~=`, `^=`, `$=`, `*=`), `:first-child`, `:last-child`, `:nth-child(n)`,
// `:first-of-type`, `:last-of-type`, `:nth-of-type(n)`, joined by a space (descendant) or `>` (child); ids, classes and
// names may carry CSS escapes (`#\31 23`, `.w-1\/2`), as the preview writes them. A selector must
// name exactly one element; otherwise the error lists candidates, each with a selector that names only it.
import { randomBytes } from "node:crypto";
import { Parser } from "htmlparser2";
import { type DefaultTreeAdapterTypes as P5, parse as parseDocument } from "parse5";

/** One element of the parsed page, with its places in the source (string indexes). */
export interface HtmlElement {
  /** Lowercase tag name. */
  tag: string;
  /** Decoded attribute values by lowercase name (the first of duplicates, as browsers do). */
  attrs: Record<string, string>;
  /** Every attribute as written: `[start, end)` of `name="value"`. */
  attrSpans: { name: string; start: number; end: number }[];
  /** Index of the `<` of the start tag. */
  start: number;
  /** Index right after the `>` of the start tag. */
  openEnd: number;
  /** Index of the end tag (`</`), or where an implied end falls; `openEnd` for a void or self-closed element. */
  closeStart: number;
  /** Index right after the element (after its end tag when it has one). */
  end: number;
  /** Whether the element can hold content (not void, not self-closed like `<path/>`). */
  hasContent: boolean;
  /** Whether its end tag is written in the source (not omitted like `</li>` before the next `<li>`). */
  explicitEnd: boolean;
  parent: HtmlElement | null;
  children: HtmlElement[];
  /** Its text with its descendants' (cut at `TEXT_KEEP` characters), for the candidates list. */
  text: string;
  /** 1-based line of its start tag. */
  line: number;
}

const TEXT_KEEP = 120;
/** Elements whose content is raw text: never escaped, never holds elements. */
const RAW_TEXT = new Set(["script", "style"]);
/** Elements whose content is text only (escaped): markup inside them shows as text. */
const TEXT_ONLY = new Set(["textarea", "title"]);
/** The page's frame: never removed, nothing inserted next to them. */
const FRAME = new Set(["html", "head", "body"]);
/** Elements HTML lets end without an end tag: a fragment may leave them open. */
/** Elements without content or end tag. */
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const OPTIONAL_END = new Set(["p", "li", "dt", "dd", "option", "optgroup", "tr", "td", "th", "thead", "tbody", "tfoot", "colgroup", "caption", "rt", "rp"]);

/** The elements of `html` in document order. Never throws. */
export function parseElements(html: string): HtmlElement[] {
  const all: HtmlElement[] = [];
  const stack: HtmlElement[] = [];
  let spans: HtmlElement["attrSpans"] = [];
  const lineStarts = [0];
  for (let i = html.indexOf("\n"); i !== -1; i = html.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineOf = (index: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  // After an end tag like `</p   >` the parser's next start index falls inside it: a tag starts at the next `<`.
  const tagStart = (index: number) => {
    if (index >= html.length || html[index] === "<") return index;
    const lt = html.indexOf("<", index);
    return lt < 0 ? html.length : lt;
  };
  const parser: Parser = new Parser(
    {
      onattribute(name) {
        // The attribute is `[startIndex, endIndex)` of the source (checked on quoted, bare and valueless values).
        spans.push({ name: name.toLowerCase(), start: parser.startIndex, end: parser.endIndex });
      },
      onopentag(tag, attribs) {
        const parent = stack.at(-1) ?? null;
        const start = tagStart(parser.startIndex);
        const attrs: Record<string, string> = Object.create(null);
        for (const [k, v] of Object.entries(attribs)) attrs[k.toLowerCase()] = v;
        const el: HtmlElement = {
          tag: tag.toLowerCase(),
          attrs,
          attrSpans: spans,
          start,
          openEnd: parser.endIndex + 1,
          closeStart: parser.endIndex + 1,
          end: parser.endIndex + 1,
          hasContent: true,
          explicitEnd: false,
          parent,
          children: [],
          text: "",
          line: lineOf(start),
        };
        spans = [];
        parent?.children.push(el);
        all.push(el);
        stack.push(el);
      },
      ontext(data) {
        for (const el of stack) if (el.text.length < TEXT_KEEP) el.text = (el.text + data).slice(0, TEXT_KEEP);
      },
      onclosetag(_tag, implied) {
        const el = stack.pop();
        if (!el) return;
        if (implied && tagStart(parser.startIndex) === el.start) {
          // A void element (`<img>`) or a self-closed one (`<path/>`): it ends with its start tag.
          el.hasContent = false;
          el.closeStart = el.end = el.openEnd;
        } else if (implied) {
          // Ended by the next tag (`<li>` after `<li>`), its parent's end tag or the end of the file: it ends there.
          el.closeStart = el.end = Math.min(tagStart(parser.startIndex), html.length);
        } else {
          el.explicitEnd = true;
          el.closeStart = tagStart(parser.startIndex);
          // `endIndex` is where the tag name ends: `</p   >` has more before its `>`.
          const gt = html.indexOf(">", parser.endIndex);
          el.end = gt < 0 ? html.length : gt + 1;
        }
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.end(html);
  return all;
}

// ---- selectors ----

type AttrOp = "=" | "~=" | "^=" | "$=" | "*=";
type Pseudo = { name: "root" | "first-child" | "last-child" | "first-of-type" | "last-of-type" } | { name: "nth-child" | "nth-of-type"; n: number };
interface Compound {
  tag?: string;
  ids: string[];
  classes: string[];
  attrs: { name: string; op?: AttrOp; value?: string }[];
  pseudos: Pseudo[];
}
/** Compounds left to right; `combinator` joins a compound to the one before it. */
type Selector = { compound: Compound; combinator: " " | ">" }[];

/** What a selector may hold, for the error a model reads. */
export const SELECTOR_HELP = "use a tag, #id, .class, [attr] or [attr=value], :nth-of-type(n) or :nth-child(n), joined by a space or >";

/**
 * The CSS identifier at `s[i]` with its escapes decoded (`\31 23` is `123`, `w-1\/2` is `w-1/2`: what `CSS.escape`
 * writes in the preview's selectors), and its length in `s`; null when none starts there.
 */
function readIdent(s: string, i: number): { value: string; length: number } | null {
  let j = i;
  let value = "";
  // One escape at `s[j]` (a backslash): a code point in hex, ended by one optional space, or the next character itself.
  const escape = (): boolean => {
    if (s[j] !== "\\" || j + 1 >= s.length || s[j + 1] === "\n" || s[j + 1] === "\r" || s[j + 1] === "\f") return false;
    const hex = /^[0-9A-Fa-f]{1,6}/.exec(s.slice(j + 1))?.[0];
    if (hex) {
      const code = parseInt(hex, 16);
      value += code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
      j += 1 + hex.length;
      if (s[j] === "\r" && s[j + 1] === "\n") j += 2;
      else if (s[j] === " " || s[j] === "\t" || s[j] === "\n" || s[j] === "\r" || s[j] === "\f") j++;
    } else {
      const ch = String.fromCodePoint(s.codePointAt(j + 1)!);
      value += ch;
      j += 1 + ch.length;
    }
    return true;
  };
  const nameChar = (start: boolean): boolean => {
    const c = s[j];
    if (c === undefined) return false;
    if (c === "\\") return escape();
    if (/[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 0x80 || (!start && /[\d-]/.test(c))) {
      value += c;
      j++;
      return true;
    }
    return false;
  };
  // `-` may lead (`-x`, `--x`, `-\31 `); a digit may not start a name.
  if (s[j] === "-") {
    value += "-";
    j++;
    if (s[j] === "-") {
      value += "-";
      j++;
    } else if (!nameChar(true)) return null;
  } else if (!nameChar(true)) return null;
  while (nameChar(false));
  return { value, length: j - i };
}

/**
 * `selector` without the CSS white space around it. Only space, tab and line breaks: a no-break space is a character of
 * a name (`#9\u00a0`), and a space right after a backslash is escaped (`#tail\ `).
 */
export function trimSelector(selector: string): string {
  let s = selector.replace(/^[ \t\n\r\f]+/, "");
  for (;;) {
    const m = /[ \t\n\r\f]$/.exec(s);
    if (!m) return s;
    const slashes = /\\*$/.exec(s.slice(0, -1))![0].length;
    if (slashes % 2 === 1) return s;
    s = s.slice(0, -1);
  }
}

/** Parses `selector`; throws with what is wrong. */
export function parseSelector(selector: string): Selector {
  const s = trimSelector(selector);
  if (!s) throw new Error("the selector is empty");
  const out: Selector = [];
  let i = 0;
  let combinator: " " | ">" = " ";
  const bad = (what: string) => new Error(`cannot read the selector ${JSON.stringify(s)} at ${JSON.stringify(s.slice(i, i + 12))}: ${what} (${SELECTOR_HELP})`);
  const ident = (what: string) => {
    const m = readIdent(s, i);
    if (!m) throw bad(`expected ${what}`);
    i += m.length;
    return m.value;
  };
  while (i < s.length) {
    const c: Compound = { ids: [], classes: [], attrs: [], pseudos: [] };
    if (s[i] === "*") i++;
    else if (/[A-Za-z]/.test(s[i]!)) c.tag = ident("a tag").toLowerCase();
    let parts = c.tag || s[i - 1] === "*" ? 1 : 0;
    for (;;) {
      const ch = s[i];
      if (ch === "#") {
        i++;
        c.ids.push(ident("an id"));
      } else if (ch === ".") {
        i++;
        c.classes.push(ident("a class"));
      } else if (ch === "[") {
        i++;
        while (s[i] === " ") i++;
        const name = ident("an attribute name").toLowerCase();
        while (s[i] === " ") i++;
        const op = /^([~^$*]?=)/.exec(s.slice(i))?.[1] as AttrOp | undefined;
        if (op) {
          i += op.length;
          while (s[i] === " ") i++;
          let value: string;
          const q = s[i];
          if (q === '"' || q === "'") {
            const close = s.indexOf(q, i + 1);
            if (close < 0) throw bad("an unclosed quote");
            value = s.slice(i + 1, close);
            i = close + 1;
          } else {
            const m = /^[^\]\s]+/.exec(s.slice(i));
            if (!m) throw bad("expected a value");
            value = m[0];
            i += value.length;
          }
          while (s[i] === " ") i++;
          if (s[i] !== "]") throw bad("expected ]");
          i++;
          c.attrs.push({ name, op, value });
        } else {
          if (s[i] !== "]") throw bad("expected ] or =");
          i++;
          c.attrs.push({ name });
        }
      } else if (ch === ":") {
        i++;
        const name = ident("a pseudo-class").toLowerCase();
        if (name === "nth-child" || name === "nth-of-type") {
          const m = /^\(\s*(\d+)\s*\)/.exec(s.slice(i));
          if (!m || Number(m[1]) < 1) throw bad(`:${name} takes a number from 1, like :${name}(2)`);
          i += m[0].length;
          c.pseudos.push({ name, n: Number(m[1]) });
        } else if (name === "root" || name === "first-child" || name === "last-child" || name === "first-of-type" || name === "last-of-type") {
          c.pseudos.push({ name });
        } else {
          throw bad(`:${name} is not supported`);
        }
      } else {
        break;
      }
      parts++;
    }
    if (parts === 0) throw bad("expected a tag, #id, .class, [attr] or :pseudo");
    out.push({ compound: c, combinator });
    // A combinator: spaces, `>` with or without spaces around it.
    const ws = /^[ \t\n\r\f]*/.exec(s.slice(i))![0];
    i += ws.length;
    if (s[i] === ">") {
      i++;
      i += /^[ \t\n\r\f]*/.exec(s.slice(i))![0].length;
      if (i >= s.length) throw bad("nothing after >");
      combinator = ">";
    } else if (i < s.length) {
      // A comma outside quotes starts a list: one selector names one element.
      if (s[i] === ",") throw new Error(`a selector names one element: no comma lists (${SELECTOR_HELP})`);
      if (!ws) throw bad("unexpected character");
      combinator = " ";
    }
  }
  return out;
}

function siblingsOf(el: HtmlElement, all: HtmlElement[]): HtmlElement[] {
  return el.parent ? el.parent.children : all.filter((e) => e.parent === null);
}

function matchesCompound(el: HtmlElement, c: Compound, all: HtmlElement[]): boolean {
  if (c.tag && el.tag !== c.tag) return false;
  for (const id of c.ids) if (el.attrs.id !== id) return false;
  if (c.classes.length) {
    const own = (el.attrs.class ?? "").split(/[ \t\n\r\f]+/);
    for (const cls of c.classes) if (!own.includes(cls)) return false;
  }
  for (const a of c.attrs) {
    const v = el.attrs[a.name];
    if (v === undefined) return false;
    if (!a.op) continue;
    const want = a.value!;
    if (a.op === "=" && v !== want) return false;
    if (a.op === "~=" && !v.split(/[ \t\n\r\f]+/).includes(want)) return false;
    if (a.op === "^=" && (!want || !v.startsWith(want))) return false;
    if (a.op === "$=" && (!want || !v.endsWith(want))) return false;
    if (a.op === "*=" && (!want || !v.includes(want))) return false;
  }
  if (c.pseudos.length) {
    const sibs = siblingsOf(el, all);
    const same = sibs.filter((x) => x.tag === el.tag);
    for (const p of c.pseudos) {
      if (p.name === "root" && el.parent !== null) return false;
      if (p.name === "first-child" && sibs[0] !== el) return false;
      if (p.name === "last-child" && sibs.at(-1) !== el) return false;
      if (p.name === "nth-child" && sibs[p.n - 1] !== el) return false;
      if (p.name === "first-of-type" && same[0] !== el) return false;
      if (p.name === "last-of-type" && same.at(-1) !== el) return false;
      if (p.name === "nth-of-type" && same[p.n - 1] !== el) return false;
    }
  }
  return true;
}

/** Whether `el` matches the compounds `sel[0..k]`, `sel[k]` matching `el` itself. */
function matchesFrom(el: HtmlElement, sel: Selector, k: number, all: HtmlElement[]): boolean {
  if (!matchesCompound(el, sel[k]!.compound, all)) return false;
  if (k === 0) return true;
  if (sel[k]!.combinator === ">") return !!el.parent && matchesFrom(el.parent, sel, k - 1, all);
  for (let p = el.parent; p; p = p.parent) if (matchesFrom(p, sel, k - 1, all)) return true;
  return false;
}

/** The elements `selector` names, in document order. Throws when the selector cannot be read. */
export function selectAll(all: HtmlElement[], selector: string | Selector): HtmlElement[] {
  const sel = typeof selector === "string" ? parseSelector(selector) : selector;
  return all.filter((el) => matchesFrom(el, sel, sel.length - 1, all));
}

const SAFE_NAME = /^-?[A-Za-z_][\w-]*$/;

/** One element's own part of a selector: its tag, id, up to two classes, `:nth-of-type` when needed among siblings. */
function ownPart(el: HtmlElement, all: HtmlElement[]): string {
  let part = el.tag;
  const id = el.attrs.id;
  if (id && SAFE_NAME.test(id)) part += `#${id}`;
  const classes = (el.attrs.class ?? "").split(/[ \t\n\r\f]+/).filter((c) => SAFE_NAME.test(c)).slice(0, 2);
  part += classes.map((c) => `.${c}`).join("");
  const twins = siblingsOf(el, all).filter((x) => matchesCompound(x, parseSelector(part)[0]!.compound, all));
  if (twins.length > 1) {
    const same = siblingsOf(el, all).filter((x) => x.tag === el.tag);
    part += `:nth-of-type(${same.indexOf(el) + 1})`;
  }
  return part;
}

/** A short selector that names only `el`: its own part, with its parents' in front (`a > b`) until it is unique. */
export function uniqueSelector(el: HtmlElement, all: HtmlElement[]): string {
  const parts: string[] = [];
  let best = "";
  for (let cur: HtmlElement | null = el; cur; cur = cur.parent) {
    parts.unshift(ownPart(cur, all));
    best = parts.join(" > ");
    const found = selectAll(all, best);
    if (found.length === 1 && found[0] === el) return best;
  }
  // Nested look-alikes (`<div><div>`): the whole path from the top, each step by its place among its siblings.
  const steps: string[] = [];
  for (let cur: HtmlElement | null = el; cur; cur = cur.parent) {
    const same = siblingsOf(cur, all).filter((x) => x.tag === cur!.tag);
    steps.unshift(`${cur.tag}${cur.parent ? "" : ":root"}:nth-of-type(${same.indexOf(cur) + 1})`);
  }
  return steps.join(" > ");
}

/** At most `max` lines, one per element: its selector, line and the start of its text. */
export function describeCandidates(els: HtmlElement[], all: HtmlElement[], max = 10): string {
  const lines = els.slice(0, max).map((el) => {
    const text = el.text.replace(/\s+/g, " ").trim();
    return `- ${uniqueSelector(el, all)} (line ${el.line})${text ? `: "${text.length > 60 ? `${text.slice(0, 57)}...` : text}"` : ""}`;
  });
  if (els.length > max) lines.push(`- and ${els.length - max} more`);
  return lines.join("\n");
}

/** The one element `selector` names; throws with the candidates when it names none or several. */
export function selectOne(html: string, selector: string): { el: HtmlElement; all: HtmlElement[] } {
  const sel = parseSelector(selector);
  const all = parseElements(html);
  const found = selectAll(all, sel);
  if (found.length === 1) return { el: found[0]!, all };
  if (found.length > 1) {
    throw new Error(`the selector ${JSON.stringify(trimSelector(selector))} matches ${found.length} elements; it must match exactly one. Pick one of these selectors:\n${describeCandidates(found, all)}`);
  }
  // Nothing: show the elements of the same tag (or with the same last id/class) to choose from.
  const last = sel.at(-1)!.compound;
  const near = all.filter((el) => (last.tag ? el.tag === last.tag : last.classes.some((c) => (el.attrs.class ?? "").split(/[ \t\n\r\f]+/).includes(c)) || last.ids.includes(el.attrs.id ?? "")));
  const hint = near.length ? ` Elements that look close:\n${describeCandidates(near, all)}` : "";
  throw new Error(`no element matches the selector ${JSON.stringify(trimSelector(selector))}.${hint}`);
}

// ---- edits ----

interface Splice {
  start: number;
  end: number;
  text: string;
}

function applySplices(html: string, splices: Splice[]): string {
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let out = html;
  for (const s of sorted) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}

/** Text that may sit between tags: `&`, `<`, `>` escaped. */
export function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/** An attribute name HTML can carry in a start tag. */
const ATTR_NAME = /^[^\s"'>/=\u0000-\u001f\u007f]+$/;

/** A file's line breaks for new text: CRLF when it has only CRLF ones (like `edit`). */
function withLineBreaks(html: string, text: string): string {
  const crlfOnly = html.includes("\r\n") && !/(^|[^\r])\n/.test(html);
  return crlfOnly ? text.replace(/\r?\n/g, "\r\n") : text;
}

/** A value of `attrs`: a string sets it, `true` sets it without a value, `null` or `false` removes it. */
export type AttrValue = string | number | boolean | null;

export interface ElementChange {
  /** New text content (escaped; raw in `<script>` / `<style>`). The element must have no child elements. */
  text?: string;
  attrs?: Record<string, AttrValue>;
  /** CSS properties set in its `style` attribute (`null` or `""` removes one); others stay. */
  style?: Record<string, string | number | null>;
}

/** `backgroundColor` -> `background-color`; custom properties (`--x`) and kebab names stay. */
function cssName(name: string): string {
  const n = name.trim();
  if (n.startsWith("--") || !/[A-Z]/.test(n)) return n.toLowerCase().startsWith("--") ? n : n.toLowerCase();
  return n.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** The declarations of a `style` value, split on `;` outside quotes and parentheses. */
function splitDeclarations(style: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i < style.length; i++) {
    const c = style[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "/" && style[i + 1] === "*") {
      // A comment is skipped whole: its `;` and `:` are not the declaration's.
      const close = style.indexOf("*/", i + 2);
      i = close < 0 ? style.length : close + 1;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      out.push(style.slice(from, i));
      from = i + 1;
    }
  }
  out.push(style.slice(from));
  return out.map((d) => d.trim()).filter(Boolean);
}

/** `style` with the properties of `change` set or removed; the other declarations keep their text and order. */
export function mergeStyle(style: string, change: Record<string, string | number | null>): string {
  const decls = splitDeclarations(style).map((d) => {
    // A written property is matched as CSS reads it: comments skipped, case-insensitively, a custom property (`--x`) as written.
    const bare = d.replace(/\/\*[^]*?(\*\/|$)/g, "");
    const colon = bare.indexOf(":");
    const written = colon > 0 ? bare.slice(0, colon).trim() : "";
    return { name: written.startsWith("--") ? written : written.toLowerCase(), text: d };
  });
  for (const [rawName, rawValue] of Object.entries(change)) {
    const name = cssName(rawName);
    if (!name || !/^(--)?[A-Za-z_-][\w-]*$/.test(name)) throw new Error(`style: ${JSON.stringify(rawName)} is not a CSS property name`);
    if (rawValue !== null && typeof rawValue !== "string" && typeof rawValue !== "number") throw new Error(`style: the value of ${name} must be a string, a number or null`);
    const value = rawValue === null ? "" : String(rawValue).trim().replace(/;+\s*$/, "");
    if (/[{}]/.test(value) || splitDeclarations(value).length > 1) throw new Error(`style: the value of ${name} must be one value, without ; or braces`);
    const at = decls.findIndex((d) => d.name === name);
    // A later duplicate of the property goes too: it would win over the new value.
    for (let i = decls.length - 1; i > at && at >= 0; i--) if (decls[i]!.name === name) decls.splice(i, 1);
    if (!value) {
      if (at >= 0) decls.splice(at, 1);
    } else if (at >= 0) {
      decls[at] = { name, text: `${name}: ${value}` };
    } else {
      decls.push({ name, text: `${name}: ${value}` });
    }
  }
  return decls.map((d) => d.text).join("; ");
}

/** The source of `el`'s start tag spliced: attributes set, replaced or removed in place, new ones after the last. */
function attrSplices(html: string, el: HtmlElement, attrs: Record<string, AttrValue>): Splice[] {
  const splices: Splice[] = [];
  // `ID` and `id` are one attribute: two changes of it would splice one place twice.
  const names = Object.keys(attrs).map((k) => k.trim().toLowerCase());
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`attrs: ${twice} is given more than once`);
  // New attributes go after the last one, or after the tag name.
  const insertAt = el.attrSpans.length ? el.attrSpans.at(-1)!.end : el.start + 1 + el.tag.length;
  let added = "";
  for (const [rawName, value] of Object.entries(attrs)) {
    const name = rawName.trim().toLowerCase();
    if (!name || !ATTR_NAME.test(name)) throw new Error(`attrs: ${JSON.stringify(rawName)} is not an attribute name`);
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new Error(`attrs: the value of ${name} must be a string, a number, true, false or null`);
    const spans = el.attrSpans.filter((s) => s.name === name);
    const remove = value === null || value === false;
    const written = remove ? "" : value === true ? name : `${name}="${escapeAttr(String(value))}"`;
    if (remove) {
      // Each copy goes with the spaces before it.
      for (const s of spans) {
        let from = s.start;
        while (from > el.start && /\s/.test(html[from - 1]!)) from--;
        splices.push({ start: from, end: s.end, text: "" });
      }
    } else if (spans.length) {
      // The original spelling of the name stays.
      const first = spans[0]!;
      const spelled = html.slice(first.start, first.start + name.length);
      splices.push({ start: first.start, end: first.end, text: spelled + written.slice(name.length) });
      for (const s of spans.slice(1)) {
        let from = s.start;
        while (from > el.start && /\s/.test(html[from - 1]!)) from--;
        splices.push({ start: from, end: s.end, text: "" });
      }
    } else {
      added += ` ${written}`;
    }
  }
  if (added) splices.push({ start: insertAt, end: insertAt, text: added });
  return splices;
}

/** What a change did, for the model: one short line. */
export interface EditOutcome {
  html: string;
  /** The element's start tag after the change (or what was inserted / removed), cut short. */
  preview: string;
}

function clip(text: string, max = 300): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 3)}...`;
}

/** `design_edit`: the element's text, attributes and inline style changed; the rest of the file as it was. */
export function editElement(html: string, selector: string, change: ElementChange): EditOutcome {
  const { text, attrs, style } = change;
  const hasAttrs = attrs && Object.keys(attrs).length > 0;
  const hasStyle = style && Object.keys(style).length > 0;
  if (text === undefined && !hasAttrs && !hasStyle) throw new Error("nothing to change: give text, attrs or style");
  if (hasStyle && attrs && Object.keys(attrs).some((k) => k.trim().toLowerCase() === "style")) {
    throw new Error("give the style either in `style` or in `attrs.style`, not both");
  }
  const { el, all } = selectOne(html, selector);
  const splices: Splice[] = [];
  const allAttrs: Record<string, AttrValue> = { ...(attrs ?? {}) };
  if (hasStyle) {
    const merged = mergeStyle(el.attrs.style ?? "", style!);
    allAttrs.style = merged || null;
  }
  if (Object.keys(allAttrs).length) splices.push(...attrSplices(html, el, allAttrs));
  if (text !== undefined) {
    if (!el.hasContent) throw new Error(`<${el.tag}> cannot hold text; change an attribute instead (alt, value, placeholder...)`);
    const raw = RAW_TEXT.has(el.tag);
    if (!raw && el.children.length) {
      throw new Error(`<${el.tag}> has ${el.children.length} child element(s) that text would delete; select the inner element that holds the text:\n${describeCandidates(el.children, all)}`);
    }
    if (raw && new RegExp(`</${el.tag}`, "i").test(text)) throw new Error(`the text of <${el.tag}> cannot contain </${el.tag}`);
    splices.push({ start: el.openEnd, end: el.closeStart, text: withLineBreaks(html, raw ? text : escapeText(text)) });
  }
  const out = applySplices(html, splices);
  // The element's new start tag: everything before it is unchanged, so it starts at the same index.
  const after = parseElements(out).find((x) => x.start === el.start);
  return { html: out, preview: clip(out.slice(el.start, after ? after.openEnd : el.openEnd)) };
}

export type InsertPosition = "before" | "after" | "prepend" | "append";
export const INSERT_POSITIONS: readonly InsertPosition[] = ["before", "after", "prepend", "append"];


/**
 * Throws when `fragment` would break the page around it: an unfinished comment, tag, quote or script, an element left
 * open or closed only by its parent's end tag (except those HTML lets end without one: `li`, `p`...), an end tag
 * without its start. `foreign`: the fragment goes inside `<svg>` / `<math>`, where `<circle/>` closes itself.
 */
export function checkFragment(fragment: string, foreign = false): string[] {
  // Marks the end of the fragment: a fragment that swallows it (a comment, a quote, a script) is unfinished. A random
  // name, so the fragment cannot hold one of its own.
  const SENTINEL = `cg-end-${randomBytes(6).toString("hex")}`;
  const prefix = foreign ? "<svg>" : "";
  const source = `${prefix}${fragment}<${SENTINEL}></${SENTINEL}>`;
  const open: { tag: string; start: number }[] = [];
  const base = foreign ? 1 : 0;
  let problem = "";
  let ended = false;
  let leftOpen: string[] = [];
  const fail = (text: string) => {
    if (!problem) problem = text;
  };
  const cbs = {
    onopentag(tag: string) {
      if (tag === SENTINEL) {
        ended = true;
        for (const o of open.slice(base)) if (!OPTIONAL_END.has(o.tag)) fail(`<${o.tag}> is not closed`);
        leftOpen = open.slice(base).map((o) => o.tag);
        return;
      }
      if (!ended) open.push({ tag, start: parser.startIndex });
    },
    onclosetag(tag: string, implied: boolean) {
      if (tag === SENTINEL || ended) return;
      const o = open.pop();
      // Closed only because its parent's end tag came: in the page it would end elsewhere.
      if (o && implied && parser.startIndex !== o.start && !OPTIONAL_END.has(tag)) fail(`<${tag}> is not closed`);
    },
  };
  // The parser drops an end tag it has no start tag for; in the page it would close an element around the fragment.
  class FragmentParser extends Parser {
    override onclosetag(start: number, endIndex: number): void {
      const tag = source.slice(start, endIndex).toLowerCase();
      // Void elements have no end tag: `</img>` is no image, `</br>` a line break of its own.
      if (!ended && tag !== SENTINEL && (VOID.has(tag) || !open.slice(base).some((o) => o.tag === tag))) fail(`</${tag}> has no start tag in the html`);
      super.onclosetag(start, endIndex);
    }
  }
  const parser: Parser = new FragmentParser(cbs, { decodeEntities: true, lowerCaseTags: true });
  parser.end(source);
  if (!ended) fail("a comment, tag, quote or script is not finished");
  if (problem) throw new Error(`the html to insert is not a whole fragment: ${problem}`);
  // Elements HTML lets end without an end tag, still open at the end (`<p>new`): innermost last.
  return leftOpen;
}

/** Whether content of `el` is SVG or MathML (inside `<svg>` / `<math>`, not back in HTML through `<foreignObject>`). */
function inForeign(el: HtmlElement | null): boolean {
  for (let cur = el; cur; cur = cur.parent) {
    if (cur.tag === "foreignobject") return false;
    if (cur.tag === "svg" || cur.tag === "math") return true;
  }
  return false;
}

/** `design_insert`: `fragment` put before, after, at the start (`prepend`) or the end (`append`) of the element. */
export function insertHtml(html: string, selector: string, position: InsertPosition, fragment: string): EditOutcome {
  if (!INSERT_POSITIONS.includes(position)) throw new Error(`position must be one of ${INSERT_POSITIONS.join(", ")}`);
  if (!fragment.trim()) throw new Error("the html to insert is empty");
  const { el, all } = selectOne(html, selector);
  if ((position === "before" || position === "after") && FRAME.has(el.tag)) throw new Error(`nothing goes ${position} <${el.tag}>; use prepend or append inside it`);
  if ((position === "prepend" || position === "append") && (!el.hasContent || RAW_TEXT.has(el.tag) || TEXT_ONLY.has(el.tag))) {
    throw new Error(`<${el.tag}> cannot hold elements; use before or after${TEXT_ONLY.has(el.tag) ? ", or design_edit with text" : ""}`);
  }
  const inside = position === "prepend" || position === "append";
  const leftOpen = checkFragment(fragment, inForeign(inside ? el : el.parent));
  // The fragment's own open `<p>` / `<li>` would take in what follows it: their end tags close the fragment.
  const closeOwn = leftOpen.reverse().map((t) => `</${t}>`).join("");
  const at = position === "before" ? el.start : position === "after" ? el.end : position === "prepend" ? el.openEnd : el.closeStart;
  // An element whose end tag is omitted (`<li>one<li>two`) ends where the next one starts: a sibling put there would
  // land inside it, so its end tag is written first.
  const before = siblingsOf(el, all).find((x) => x.end === el.start && x !== el);
  const open = position === "after" && el.hasContent && !el.explicitEnd ? el : position === "before" && before && before.hasContent && !before.explicitEnd ? before : null;
  // Appending inside an element whose last child left its end tag out (`<div><p>old</div>`): those end tags come first,
  // or the fragment would land in that child.
  let closeInner = "";
  if (position === "append") {
    for (let c = el.children.at(-1); c && c.hasContent && !c.explicitEnd && c.end === el.closeStart; c = c.children.at(-1)) closeInner = `</${c.tag}>` + closeInner;
  }
  const text = (open ? `</${open.tag}>` : "") + closeInner + withLineBreaks(html, fragment) + closeOwn;
  const out = html.slice(0, at) + text + html.slice(at);
  checkPlacement(html, out, el.start, position, at, at + text.length);
  return { html: out, preview: clip(fragment) };
}

/** A parse5 element's name for an error: its tag and id. */
function p5Name(node: P5.ParentNode | null): string {
  if (!node || !("tagName" in node)) return "the page";
  const id = node.attrs.find((a) => a.name === "id")?.value;
  return `<${node.tagName}${id ? ` id="${id}"` : ""}>`;
}

/** Where the browser puts a node of a page. */
interface Placement {
  node: P5.ChildNode;
  parent: P5.ParentNode | null;
  /** `@index` of a parent written in the source; the tag of one the browser made up (`body`, `tbody`) with its own key. */
  key: string;
  /** Whether the nearest parent written in the source is in the inserted text. */
  inNew: boolean;
}

/** Space the browser leaves where it is, even between table parts: HTML white space, not a no-break space. */
const HTML_SPACE = /^[ \t\n\r\f]*$/;

/**
 * The page parsed as a browser does (parse5, the HTML standard's rules): its elements and texts by start index. `toOld`
 * maps an index of `html` to the page before the change, or null for one in the inserted text; `added` has the nodes
 * that start in the inserted text, `starts` the start indexes of all its elements.
 */
function placements(html: string, toOld: (index: number) => number | null) {
  // A browser drops the BOM when it decodes the file: parsed with it, it would be text before the doctype.
  const bom = html.startsWith("\ufeff") ? 1 : 0;
  const doc = parseDocument(bom ? html.slice(bom) : html, { sourceCodeLocationInfo: true });
  // A template's content is a fragment of its own: its nodes count as the template's.
  const hostOf = new Map<P5.ParentNode, P5.ParentNode>();
  const startOf = (node: P5.Node): number | undefined => {
    const at = "sourceCodeLocation" in node ? node.sourceCodeLocation?.startOffset : undefined;
    return at === undefined ? undefined : at + bom;
  };
  const up = (node: P5.ParentNode): P5.ParentNode | null => {
    const p = "parentNode" in node ? node.parentNode : null;
    return p ? (hostOf.get(p) ?? p) : null;
  };
  const keyOf = (node: P5.ParentNode | null): string => {
    if (!node || node.nodeName === "#document") return "";
    const start = startOf(node);
    if (start !== undefined) {
      const old = toOld(start);
      return old === null ? "new" : `@${old}`;
    }
    return `${node.nodeName}/${keyOf(up(node))}`;
  };
  const inNew = (node: P5.ParentNode | null): boolean => {
    for (let cur = node; cur; cur = up(cur)) {
      const start = startOf(cur);
      if (start !== undefined) return toOld(start) === null;
    }
    return false;
  };
  const elements = new Map<number, Placement>();
  const texts = new Map<number, Placement>();
  const added: Placement[] = [];
  /** Each element of the inserted text: the start of its nearest parent written in the source (not a made-up `tbody`). */
  const starts = new Map<number, number | undefined>();
  const located = (node: P5.ParentNode | null): number | undefined => {
    for (let cur = node; cur; cur = up(cur)) {
      const start = startOf(cur);
      if (start !== undefined) return start;
    }
    return undefined;
  };
  const walk = (node: P5.ParentNode, host: P5.ParentNode) => {
    if ("content" in node && node.content) {
      hostOf.set(node.content, node);
      walk(node.content, node);
    }
    for (const child of node.childNodes) {
      const start = startOf(child);
      if (start !== undefined) {
        const place: Placement = { node: child, parent: host, key: keyOf(host), inNew: inNew(host) };
        const old = toOld(start);
        if (old === null) {
          if ("tagName" in child) starts.set(start, located(host));
          if (!place.inNew) added.push(place);
        } else if ("tagName" in child) elements.set(old, place);
        else if (child.nodeName === "#text") texts.set(old, place);
      }
      if ("childNodes" in child) walk(child, child);
    }
  };
  walk(doc, doc);
  const isNew = (node: P5.Node) => {
    const start = startOf(node);
    return start !== undefined && toOld(start) === null;
  };
  return { elements, texts, added, starts, isNew };
}

/**
 * Throws when the browser would not keep the html put at `[from, to)` of `out` as it is written there, or would move
 * an element of the page because of it: `<p>` cannot hold a `<div>` (the browser ends the paragraph before it), a table
 * row cannot hold text, a `<td>` outside a table is dropped. Both pages are parsed as a browser does: each top node of
 * the insertion must get the target element (`inside`) or the target's parent as its parent, each of its elements must
 * be in the page, and every element of the page must keep its parent.
 */
function checkPlacement(html: string, out: string, target: number, position: InsertPosition, from: number, to: number): void {
  const inside = position === "prepend" || position === "append";
  const before = placements(html, (i) => i);
  const after = placements(out, (i) => (i < from ? i : i >= to ? i - (to - from) : null));
  const targetBefore = before.elements.get(target);
  if (!targetBefore) {
    throw new Error(`the browser ignores the start tag of the selected element here (like a <td> outside a table), so html cannot go ${inside ? "into" : "next to"} it; select another element`);
  }
  const want = inside ? { key: `@${target}`, node: targetBefore.node as P5.ParentNode } : { key: targetBefore.key, node: targetBefore.parent };
  const hint = `${inside ? `Insert it before or after ${p5Name(want.node)}` : "Insert it at another place"}, or use an element that fits there (inside a paragraph: <span>, <b>, <a>; inside a table row: <td>).`;
  const what = (node: P5.ChildNode) => ("tagName" in node ? `<${node.tagName}>` : node.nodeName === "#text" ? "text" : "a comment");
  for (const place of after.added) {
    if (place.key === want.key) continue;
    if (place.node.nodeName === "#text" && HTML_SPACE.test((place.node as P5.TextNode).value)) continue;
    throw new Error(`the browser would move ${what(place.node)} out of ${p5Name(want.node)} into ${p5Name(place.parent)}: HTML does not allow it there, so the page would not match the file. ${hint}`);
  }
  // Text the browser moves next to text of the page (before a table) joins it: that text grows outside the target.
  for (const [start, place] of after.texts) {
    const old = before.texts.get(start);
    const grew = old && (place.node as P5.TextNode).value !== (old.node as P5.TextNode).value;
    if (grew && place.key !== want.key && !HTML_SPACE.test((place.node as P5.TextNode).value.slice((old.node as P5.TextNode).value.length))) {
      throw new Error(`the browser would move text out of ${p5Name(want.node)} into ${p5Name(place.parent)}: HTML does not allow it there, so the page would not match the file. ${hint}`);
    }
  }
  // Tags the browser drops (`<td>` outside a table), elements it moves out of their parent in the inserted html
  // (a `<div>` written in a `<table>`): the file would show what the page does not have.
  const inRange = (i: number) => i >= from && i < to;
  for (const el of parseElements(out)) {
    if (!inRange(el.start)) continue;
    if (!after.starts.has(el.start)) {
      throw new Error(`the browser would drop the tag <${el.tag}> here (HTML does not allow it in ${p5Name(want.node)}), so the page would not match the file. ${hint}`);
    }
    if (el.parent && inRange(el.parent.start) && after.starts.get(el.start) !== el.parent.start) {
      throw new Error(`the browser would move <${el.tag}> out of the <${el.parent.tag}> it is written in: HTML does not allow it there, so the page would not match the file. Fix the html to insert.`);
    }
  }
  // Before or after: the new nodes must be next to the target in the page too (the target itself may sit elsewhere,
  // like a `<div>` written in a table that the browser shows before it).
  if (!inside) {
    const node = after.elements.get(target)?.node;
    const sibs = (node?.parentNode?.childNodes ?? []).filter((n) => !(n.nodeName === "#text" && HTML_SPACE.test((n as P5.TextNode).value)));
    const at = node ? sibs.indexOf(node) : -1;
    const next = sibs[position === "after" ? at + 1 : at - 1];
    // Text written before the target joins the page's text in front of it: that text has grown.
    const grown = (n: P5.ChildNode | undefined) => {
      if (n?.nodeName !== "#text") return false;
      const start = [...after.texts].find(([, p]) => p.node === n)?.[0];
      const old = start === undefined ? undefined : before.texts.get(start);
      return !!old && (old.node as P5.TextNode).value !== (n as P5.TextNode).value;
    };
    if (at < 0 || !next || !(after.isNew(next) || (position === "before" && grown(next)))) {
      throw new Error(`the browser shows ${p5Name(node as P5.Element | undefined ?? null)} at another place than the file has it (HTML does not allow it there), so html put ${position} it would not land next to it; select another element`);
    }
  }
  for (const [start, place] of before.elements) {
    const now = after.elements.get(start);
    if (now && now.key === place.key) continue;
    throw new Error(`the browser would move ${what(place.node)} of the page out of ${p5Name(place.parent)}${now ? ` into ${p5Name(now.parent)}` : ""} because of this html: HTML does not allow it there. ${hint}`);
  }
}

/** `design_remove`: the element and its content gone; a line it filled alone goes with it. */
export function removeElement(html: string, selector: string): EditOutcome {
  const { el } = selectOne(html, selector);
  if (FRAME.has(el.tag)) throw new Error(`<${el.tag}> cannot be removed`);
  let start = el.start;
  let end = el.end;
  // The element alone on its lines: its indentation and the line break after it go too.
  const lineStart = html.lastIndexOf("\n", start - 1) + 1;
  const nl = html.indexOf("\n", end);
  const lineEnd = nl < 0 ? html.length : nl;
  if (/^[ \t]*$/.test(html.slice(lineStart, start)) && /^[ \t\r]*$/.test(html.slice(end, lineEnd))) {
    start = lineStart;
    end = nl < 0 ? html.length : nl + 1;
  }
  return { html: html.slice(0, start) + html.slice(end), preview: clip(html.slice(el.start, el.openEnd)) };
}

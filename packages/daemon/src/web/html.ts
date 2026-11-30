// A page as the model reads it (WEB-135, layer 2 «очистка»): only the text a person sees. Scripts, styles, comments,
// forms, `meta`, image `alt` text, hidden elements (`hidden`, `aria-hidden`, inline styles and simple `<style>` rules
// that hide, the usual «screen reader only» classes) go; so do invisible and zero-width characters. Headings, lists,
// links, quotes, code and tables come out as Markdown. The parser is htmlparser2 (MIT): it never runs the page's code.
import { parseDocument } from "htmlparser2";

/** The node shapes of htmlparser2's DOM this file reads. */
interface Node {
  type: string;
  parent: Node | null;
}
interface TextNode extends Node {
  data: string;
}
interface ElementNode extends Node {
  name: string;
  attribs: Record<string, string>;
  children: Node[];
}

const isElement = (n: Node): n is ElementNode => n.type === "tag" || n.type === "script" || n.type === "style";
const isText = (n: Node): n is TextNode => n.type === "text";

/**
 * Characters a person does not see but a model reads: zero-width and joiner characters, bidi controls, the invisible
 * operators, tag characters (U+E0000..E007F, used to hide ASCII text), variation selectors (U+E0100.. too), fillers, soft hyphen, BOM,
 * and control characters other than tab and newline.
 */
const INVISIBLE_RANGES: [number, number][] = [
  [0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160],
  [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
/** Spaces other than the plain one: they become plain spaces. */
const SPACE_RANGES: [number, number][] = [[0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]];
/** A character class of code point ranges, written with escapes (the source stays ASCII). */
const charClass = (ranges: [number, number][]) =>
  new RegExp(`[${ranges.map(([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`).join("")}]`, "gu");
const INVISIBLE = charClass(INVISIBLE_RANGES);
const SPACES = charClass(SPACE_RANGES);

/** `text` without invisible characters; other unusual spaces become plain ones. */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "").replace(SPACES, " ");
}

/** Elements whose content is never page text. */
const DROP = new Set([
  "head", "script", "style", "noscript", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "svg", "math",
  "canvas", "audio", "video", "picture", "source", "track", "map", "img", "meta", "link", "base", "input", "select", "option",
  "optgroup", "textarea", "button", "datalist", "dialog", "nav", "form", "param", "title",
]);

/** Classes sites use to hide text from the eye (Bootstrap, Tailwind, WordPress and the like). */
const HIDING_CLASSES = new Set(["hidden", "d-none", "sr-only", "visually-hidden", "visuallyhidden", "screen-reader-text", "screenreader-only", "invisible", "hide", "is-hidden", "u-hidden", "offscreen"]);

const BLOCK = new Set([
  "address", "article", "aside", "body", "center", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer",
  "header", "hgroup", "html", "main", "section", "summary", "caption", "tbody", "thead", "tfoot",
]);

/** Inline style that hides the element (or shrinks it to nothing). */
export function hidesByStyle(style: string): boolean {
  // A style longer than any real one is cut: the checks below stay cheap on a hostile page.
  const s = style.slice(0, MAX_STYLE).toLowerCase().replace(/\s+/g, "").replace(/!important/g, "");
  if (/(^|;)display:none/.test(s)) return true;
  if (/(^|;)visibility:(hidden|collapse)/.test(s)) return true;
  if (/(^|;)opacity:0*\.?0*(;|$)/.test(s)) return true;
  if (/(^|;)font-size:0+(\.0*)?(px|em|rem|pt|%)?(;|$)/.test(s)) return true;
  if (/(^|;)(width|height|max-width|max-height):0+(\.0*)?(px|em|rem|%)?(;|$)/.test(s) && /overflow:hidden/.test(s)) return true;
  if (/(^|;)(left|top|right|text-indent|margin-left|margin-top):-\d{3,}/.test(s)) return true;
  if (/(^|;)clip:rect\(0(px)?,?0(px)?,?0(px)?,?0(px)?\)/.test(s) || /(^|;)clip-path:inset\(50%\)/.test(s)) return true;
  if (/(^|;)transform:scale\(0\)/.test(s)) return true;
  if (/(^|;)color:transparent/.test(s)) return true;
  return false;
}

/** Longest inline style checked, characters. */
const MAX_STYLE = 2000;
/** Most `<style>` text of a page read for hiding rules, characters. */
const MAX_CSS = 256 * 1024;

/**
 * The innermost `selector { body }` rules of a style sheet (those inside `@media` included), comments left out, in one
 * pass over the text: no backtracking on a hostile page.
 */
function cssRules(css: string): { selector: string; body: string }[] {
  const parts: string[] = [];
  for (let i = 0; i < css.length; ) {
    const c = css.indexOf("/*", i);
    if (c < 0) {
      parts.push(css.slice(i));
      break;
    }
    parts.push(css.slice(i, c));
    const end = css.indexOf("*/", c + 2);
    if (end < 0) break;
    i = end + 2;
  }
  const text = parts.join("");
  const out: { selector: string; body: string }[] = [];
  // `start`: where the text before the next `{` began; `selector`/`open`: the innermost open block.
  let start = 0;
  let selector = "";
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") {
      selector = text.slice(start, i);
      open = i;
      start = i + 1;
    } else if (c === "}") {
      if (open >= 0) out.push({ selector, body: text.slice(open + 1, i) });
      open = -1;
      start = i + 1;
    } else if (c === ";" && open < 0) {
      start = i + 1;
    }
  }
  return out;
}

/** Simple selectors (`.class`, `#id`, `tag.class`) that `<style>` blocks of the page hide. */
function hiddenSelectors(doc: ElementNode): { classes: Set<string>; ids: Set<string> } {
  const classes = new Set<string>();
  const ids = new Set<string>();
  const walk = (n: Node) => {
    if (!isElement(n)) {
      if (n.type === "root") for (const c of (n as ElementNode).children) walk(c);
      return;
    }
    if (n.name === "style") {
      const css = n.children.filter(isText).map((t) => t.data).join("").slice(0, MAX_CSS);
      for (const rule of cssRules(css)) {
        if (rule.selector.includes("@") || !hidesByStyle(rule.body)) continue;
        for (const sel of rule.selector.slice(0, MAX_STYLE).split(",")) {
          const t = sel.trim();
          // Kept with the element it names (`p.tiny` hides a `p`, not a `div` of that class); "" for any element.
          const c = /^([a-z0-9]+)?\.([\w-]+)$/i.exec(t);
          if (c) classes.add(`${(c[1] ?? "").toLowerCase()}.${c[2]}`);
          const i = /^([a-z0-9]+)?#([\w-]+)$/i.exec(t);
          if (i) ids.add(`${(i[1] ?? "").toLowerCase()}#${i[2]}`);
        }
      }
    }
    for (const c of n.children) walk(c);
  };
  walk(doc);
  return { classes, ids };
}

function isHidden(e: ElementNode, rules: { classes: Set<string>; ids: Set<string> }): boolean {
  const a = e.attribs;
  if (a.hidden !== undefined) return true;
  if ((a["aria-hidden"] ?? "").trim().toLowerCase() === "true") return true;
  if (a.style && hidesByStyle(a.style)) return true;
  for (const c of (a.class ?? "").split(/\s+/)) {
    if (c && (HIDING_CLASSES.has(c.toLowerCase()) || rules.classes.has(`.${c}`) || rules.classes.has(`${e.name}.${c}`))) return true;
  }
  if (a.id && (rules.ids.has(`#${a.id}`) || rules.ids.has(`${e.name}#${a.id}`))) return true;
  return false;
}

/** A link target worth showing: an absolute http(s) URL, resolved against the page. */
function linkOf(href: string | undefined, base: URL | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(stripInvisible(href).trim(), base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

/** Builds the Markdown text out of block and inline pieces. */
class Out {
  private lines: string[] = [];
  private current = "";
  /** Blank lines wanted before the next text. */
  private gap = 0;
  prefix = "";

  /** Starts a line with `mark` (a list marker with its indent), kept as is. */
  start(mark: string): void {
    this.block();
    if (this.lines.length > 0) for (let i = 0; i < this.gap; i++) this.lines.push(this.prefix.trimEnd());
    this.gap = 0;
    this.current = `${this.prefix}${mark}`;
  }

  text(t: string): void {
    if (t === "") return;
    if (this.current === "") {
      if (this.lines.length > 0) for (let i = 0; i < this.gap; i++) this.lines.push(this.prefix.trimEnd());
      this.gap = 0;
      t = t.replace(/^ +/, "");
      if (t === "") return;
      this.current = this.prefix;
    } else if (this.current.endsWith(" ") && t.startsWith(" ")) t = t.replace(/^ +/, "");
    this.current += t;
  }

  /** Ends the current line; `blank` asks for an empty line before the next text. */
  block(blank = false): void {
    if (this.current.trim() !== "" && this.current !== this.prefix && !/^\s*(?:[-*]|\d+\.)\s*$/.test(this.current.slice(this.prefix.length))) {
      this.lines.push(this.current.trimEnd());
    }
    this.current = "";
    if (blank) this.gap = Math.max(this.gap, 1);
  }

  /** A preformatted line, as is. */
  raw(line: string): void {
    this.block();
    if (this.lines.length > 0) for (let i = 0; i < this.gap; i++) this.lines.push("");
    this.gap = 0;
    this.lines.push(`${this.prefix}${line}`);
  }

  result(): string {
    this.block();
    return this.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
}

/** The text of an element as one line (for links, headings, table cells). */
function inlineText(e: ElementNode, rules: { classes: Set<string>; ids: Set<string> }): string {
  let s = "";
  const walk = (n: Node) => {
    if (isText(n)) s += n.data;
    else if (isElement(n) && !DROP.has(n.name) && !isHidden(n, rules)) {
      if (n.name === "br") s += " ";
      for (const c of n.children) walk(c);
      if (BLOCK.has(n.name) || n.name === "p" || n.name === "li") s += " ";
    }
  };
  for (const c of e.children) walk(c);
  return stripInvisible(s).replace(/\s+/g, " ").trim();
}

function render(root: ElementNode, base: URL | undefined, rules: { classes: Set<string>; ids: Set<string> }): string {
  const out = new Out();
  const lists: { ordered: boolean; n: number }[] = [];
  const walk = (n: Node, pre: boolean) => {
    if (isText(n)) {
      const t = stripInvisible(n.data);
      out.text(pre ? t : t.replace(/\s+/g, " "));
      return;
    }
    if (!isElement(n)) return; // comments, CDATA, processing instructions
    const name = n.name;
    if (DROP.has(name) || isHidden(n, rules)) return;
    const kids = () => {
      for (const c of n.children) walk(c, pre);
    };
    const h = /^h([1-6])$/.exec(name);
    if (h) {
      const t = inlineText(n, rules);
      out.block(true);
      if (t) out.text(`${"#".repeat(Number(h[1]))} ${t}`);
      out.block(true);
      return;
    }
    switch (name) {
      case "br":
        out.block();
        return;
      case "hr":
        out.block(true);
        out.text("---");
        out.block(true);
        return;
      case "p":
        out.block(true);
        kids();
        out.block(true);
        return;
      case "a": {
        const href = linkOf(n.attribs.href, base);
        const t = inlineText(n, rules);
        if (!t) return;
        out.text(href && href !== t ? `[${t.replace(/[[\]]/g, "")}](${href.replace(/[()\s]/g, encodeURIComponent)})` : t);
        return;
      }
      case "ul":
      case "ol":
        out.block(lists.length === 0);
        lists.push({ ordered: name === "ol", n: 0 });
        kids();
        lists.pop();
        out.block(lists.length === 0);
        return;
      case "li": {
        out.block();
        const list = lists[lists.length - 1];
        const depth = Math.max(0, lists.length - 1);
        const mark = list?.ordered ? `${++list.n}. ` : "- ";
        out.start(`${"  ".repeat(depth)}${mark}`);
        kids();
        out.block();
        return;
      }
      case "blockquote": {
        out.block(true);
        const before = out.prefix;
        out.prefix = `${before}> `;
        kids();
        out.block();
        out.prefix = before;
        out.block(true);
        return;
      }
      case "pre": {
        const text = stripInvisible(textOf(n, rules)).replace(/\n+$/, "");
        out.block(true);
        out.raw("```");
        for (const line of text.split("\n")) out.raw(line);
        out.raw("```");
        out.block(true);
        return;
      }
      case "code":
        if (pre) return kids();
        {
          const t = inlineText(n, rules);
          if (t) out.text(` \`${t.replace(/`/g, "'")}\` `);
        }
        return;
      case "tr": {
        out.block();
        const cells = n.children.filter((c): c is ElementNode => isElement(c) && (c.name === "td" || c.name === "th") && !isHidden(c, rules));
        const row = cells.map((c) => inlineText(c, rules).replace(/\|/g, "/")).join(" | ");
        if (row.replace(/[\s|]/g, "")) out.text(`| ${row} |`);
        out.block();
        return;
      }
      case "table":
        out.block(true);
        kids();
        out.block(true);
        return;
      default:
        if (BLOCK.has(name)) {
          out.block();
          kids();
          out.block();
          return;
        }
        kids();
    }
  };
  walk(root, false);
  return out.result();
}

/** The raw text inside `e` (for `pre`), hidden parts left out. */
function textOf(e: ElementNode, rules: { classes: Set<string>; ids: Set<string> }): string {
  let s = "";
  const walk = (n: Node) => {
    if (isText(n)) s += n.data;
    else if (isElement(n) && !DROP.has(n.name) && !isHidden(n, rules)) {
      if (n.name === "br") s += "\n";
      for (const c of n.children) walk(c);
    }
  };
  walk(e);
  return s;
}

/** The first element `test` picks, depth first; a subtree `prune` picks is not looked into. */
function find(n: Node, test: (e: ElementNode) => boolean, prune?: (e: ElementNode) => boolean): ElementNode | undefined {
  if (!isElement(n) && n.type !== "root") return undefined;
  const e = n as ElementNode;
  if (isElement(n) && prune?.(e)) return undefined;
  if (isElement(n) && test(e)) return e;
  for (const c of e.children ?? []) {
    const f = find(c, test, prune);
    if (f) return f;
  }
  return undefined;
}

/** The page's title and its readable text in Markdown. `base`: the page's URL, for relative links. */
export function htmlToText(html: string, base?: URL): { title: string; text: string } {
  const doc = parseDocument(html, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true }) as unknown as ElementNode;
  const titleEl = find(doc, (e) => e.name === "title");
  const title = titleEl ? stripInvisible(titleEl.children.filter(isText).map((t) => t.data).join("")).replace(/\s+/g, " ").trim() : "";
  const rules = hiddenSelectors(doc);
  // The page's own main part when it marks one; else the whole body.
  // Not one inside a hidden or dropped part: rendering from it would skip that part's check.
  const main = find(doc, (e) => e.name === "main" || (e.attribs.role ?? "").toLowerCase() === "main", (e) => DROP.has(e.name) || isHidden(e, rules));
  // Without one, the whole document: rendering from its top checks every ancestor of the body (a hidden `html`).
  const root = main ?? doc;
  const text = render(root.type === "root" ? ({ ...root, type: "tag", name: "div", attribs: {} } as ElementNode) : root, base, rules);
  return { title: title.slice(0, 300), text };
}

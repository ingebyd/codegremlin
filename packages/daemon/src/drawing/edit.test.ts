// Point edits of a drawing (CNV-170): selectors, the three edits, bytes outside the change, the file rules shared with
// design_show, the linter after the change, permissions.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintAfterWrite } from "../html-lint.ts";
import { decide, taintedCall } from "../permissions/policy.ts";
import { PermissionRules } from "../permissions/store.ts";
import type { PermissionReason } from "../protocol.ts";
import { createDesignEditTool, createDesignEditTools, createDesignInsertTool, createDesignRemoveTool, DESIGN_EDIT_TOOL, type DesignEditOptions } from "./edit.ts";
import { checkFragment, editElement, insertHtml, mergeStyle, parseSelector, removeElement, selectOne } from "./html-edit.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "design-edit-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

const PAGE = [
  "<!doctype html>",
  '<html lang="en">',
  "<head><style>.hero{color:#111}</style></head>",
  "<body>",
  '  <section class="hero" id="top">',
  "    <h1 class=title>Old  title</h1>",
  '    <a class="btn primary" href="/buy" data-x=\'1\'>Buy &amp; go</a>',
  '    <a class="btn" href="/more">More</a>',
  "  </section>",
  "  <ul>",
  "    <li>One",
  "    <li>Two",
  "  </ul>",
  '  <img src="a.png" alt="A">',
  '  <p style="color: red; margin:0 auto;">Text</p>',
  "</body>",
  "</html>",
  "",
].join("\n");

/** `after` equals `before` outside `[from, to)` of `before`, which became `middle` in `after`. */
function onlyChanged(before: string, after: string, from: number, to: number, middle: string): void {
  expect(after.slice(0, from)).toBe(before.slice(0, from));
  expect(after.slice(after.length - (before.length - to))).toBe(before.slice(to));
  expect(after.slice(from, after.length - (before.length - to))).toBe(middle);
}

describe("selectors", () => {
  test("tag, id, class, attributes, pseudo-classes, descendant and child", () => {
    const one = (sel: string) => {
      const { el } = selectOne(PAGE, sel);
      return PAGE.slice(el.start, el.openEnd);
    };
    expect(one("h1")).toBe("<h1 class=title>");
    expect(one("#top")).toBe('<section class="hero" id="top">');
    expect(one("a.btn.primary")).toStartWith('<a class="btn primary"');
    expect(one('a[href="/more"]')).toBe('<a class="btn" href="/more">');
    expect(one("a[href^=/m]")).toBe('<a class="btn" href="/more">');
    expect(one("[data-x]")).toStartWith('<a class="btn primary"');
    expect(one("section > a:nth-of-type(2)")).toBe('<a class="btn" href="/more">');
    expect(one("body ul li:last-child")).toBe("<li>");
    expect(one("section :first-child")).toBe("<h1 class=title>");
    expect(one("img[alt=A]")).toBe('<img src="a.png" alt="A">');
  });

  test("an empty, unreadable or listed selector is an error that says what is allowed", () => {
    expect(() => parseSelector("   ")).toThrow("the selector is empty");
    expect(() => parseSelector("h1, h2")).toThrow(/no comma lists/);
    expect(() => parseSelector("a:hover")).toThrow(/:hover is not supported.*use a tag, #id/);
    expect(() => parseSelector("a[href")).toThrow(/expected ] or =/);
    expect(() => parseSelector("div >")).toThrow(/nothing after >/);
    expect(() => parseSelector("li:nth-child(0)")).toThrow(/takes a number from 1/);
  });

  test("several matches: an error listing a selector for each, which names only it", () => {
    let message = "";
    try {
      selectOne(PAGE, "a");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('the selector "a" matches 2 elements; it must match exactly one');
    expect(message).toContain('- a.btn.primary (line 7): "Buy & go"');
    expect(message).toContain('- a.btn:nth-of-type(2) (line 8): "More"');
    for (const sel of ["a.btn.primary", "a.btn:nth-of-type(2)"]) expect(() => selectOne(PAGE, sel)).not.toThrow();
    // Two items of one list without classes: positions tell them apart.
    expect(() => selectOne(PAGE, "li")).toThrow(/li:nth-of-type\(1\) \(line 11\): "One"/);
  });

  test("no match: an error, with elements of the same tag to pick from", () => {
    expect(() => selectOne(PAGE, "h2")).toThrow('no element matches the selector "h2".');
    expect(() => selectOne(PAGE, "section > li")).toThrow(/Elements that look close:\n- li:nth-of-type\(1\)/);
  });
});

describe("design_edit (editElement)", () => {
  test("text: escaped, only the element's content changes", () => {
    const { el } = selectOne(PAGE, "h1");
    const out = editElement(PAGE, "h1", { text: "New <b> & co" }).html;
    onlyChanged(PAGE, out, el.openEnd, el.closeStart, "New &lt;b&gt; &amp; co");
  });

  test("text of an element with child elements or of a void element: an error naming the children", () => {
    expect(() => editElement(PAGE, "#top", { text: "x" })).toThrow(/has 3 child element\(s\)[^]*\n- h1\.title \(line 6\)/);
    expect(() => editElement(PAGE, "img", { text: "x" })).toThrow(/cannot hold text/);
  });

  test("text of <style> is raw, but cannot end the element", () => {
    const out = editElement(PAGE, "style", { text: ".hero{color:#222}>x" }).html;
    expect(out).toContain("<style>.hero{color:#222}>x</style>");
    expect(() => editElement(PAGE, "style", { text: "</style><script>" })).toThrow(/cannot contain <\/style/);
  });

  test("attrs: replaced in place with the original spelling, added after the last, removed with their space", () => {
    const out = editElement(PAGE, "a.primary", { attrs: { href: "/pay?a=1&b=2", "data-x": null, title: 'say "hi"', hidden: true, id: 7 } }).html;
    expect(out).toContain('<a class="btn primary" href="/pay?a=1&amp;b=2" title="say &quot;hi&quot;" hidden id="7">Buy &amp; go</a>');
    // Bare values change too; removing a missing attribute changes nothing; an element with no attributes gets one.
    expect(editElement(PAGE, "h1", { attrs: { class: "title big" } }).html).toContain('<h1 class="title big">');
    expect(editElement(PAGE, "ul", { attrs: { role: "list" } }).html).toContain('<ul role="list">');
    expect(editElement(PAGE, "ul", { attrs: { role: "list", nothing: false } }).html).toContain('<ul role="list">');
    expect(() => editElement(PAGE, "ul", { attrs: { "bad name": "x" } })).toThrow(/not an attribute name/);
    expect(() => editElement(PAGE, "ul", {})).toThrow(/nothing to change/);
  });

  test("style: one property set, one added, one removed; the others keep their text", () => {
    expect(mergeStyle("color: red; margin:0 auto;", { color: "#0a7", paddingTop: 4, margin: null })).toBe("color: #0a7; padding-top: 4");
    expect(mergeStyle("background: url(data:a;b) no-repeat", { color: "red" })).toBe("background: url(data:a;b) no-repeat; color: red");
    expect(mergeStyle("--gap: 4px", { "--gap": "8px" })).toBe("--gap: 8px");
    const { el } = selectOne(PAGE, "p");
    const out = editElement(PAGE, "p", { style: { color: "blue" } }).html;
    onlyChanged(PAGE, out, el.attrSpans[0]!.start, el.attrSpans[0]!.end, 'style="color: blue; margin:0 auto"');
    // No style left: the attribute goes; a new style on an element without one is added.
    expect(editElement(PAGE, "p", { style: { color: null, margin: "" } }).html).toContain("<p>Text</p>");
    expect(editElement(PAGE, "h1", { style: { color: "red" } }).html).toContain('<h1 class=title style="color: red">');
    expect(() => editElement(PAGE, "p", { style: { color: "red; display:none" } })).toThrow(/one value/);
    expect(() => editElement(PAGE, "p", { style: { color: "red" }, attrs: { style: "x" } })).toThrow(/not both/);
  });

  test("text, attrs and style at once; the preview is the new start tag", () => {
    const r = editElement(PAGE, "#top > h1", { text: "Hi", attrs: { id: "t" }, style: { color: "red" } });
    expect(r.html).toContain('<h1 class=title id="t" style="color: red">Hi</h1>');
    expect(r.preview).toBe('<h1 class=title id="t" style="color: red">');
  });
});

describe("design_insert and design_remove", () => {
  test("before, after, prepend, append: only the fragment is added", () => {
    const { el } = selectOne(PAGE, "#top");
    const frag = "<p>new</p>";
    const at = { before: el.start, after: el.end, prepend: el.openEnd, append: el.closeStart } as const;
    for (const pos of ["before", "after", "prepend", "append"] as const) {
      const out = insertHtml(PAGE, "#top", pos, frag).html;
      onlyChanged(PAGE, out, at[pos], at[pos], frag);
    }
    // An item ended by the next item: its end tag is written first, so the new element is a sibling (codex round 1).
    expect(insertHtml(PAGE, "li:first-child", "after", "<b>new</b>").html).toContain("<li>One\n    </li><b>new</b><li>Two");
    expect(insertHtml(PAGE, "li:nth-of-type(2)", "before", "<b>new</b>").html).toContain("<li>One\n    </li><b>new</b><li>Two");
  });

  test("bad places and broken fragments are refused", () => {
    expect(() => insertHtml(PAGE, "img", "append", "<b>x</b>")).toThrow(/cannot hold elements/);
    expect(() => insertHtml(PAGE, "body", "after", "<p>x</p>")).toThrow(/nothing goes after <body>/);
    expect(() => insertHtml(PAGE, "#top", "inside" as never, "<p>x</p>")).toThrow(/position must be one of before, after, prepend, append/);
    expect(() => insertHtml(PAGE, "#top", "after", "  ")).toThrow(/empty/);
    expect(() => checkFragment("<div><p>x</p>")).toThrow(/<div> is not closed/);
    expect(() => checkFragment("<p>x</p></section>")).toThrow(/<\/section> has no start tag/);
    for (const ok of ["<li>a<li>b", "<p>x", "text only", "<img src=x><br>", "<svg><path d='M0'/></svg>"]) expect(() => checkFragment(ok)).not.toThrow();
  });

  test("remove: the element with its content; a line it filled alone goes with it", () => {
    const out = removeElement(PAGE, "img").html;
    expect(out).toBe(PAGE.replace('  <img src="a.png" alt="A">\n', ""));
    expect(removeElement(PAGE, "a.primary").html).toBe(PAGE.replace("    <a class=\"btn primary\" href=\"/buy\" data-x='1'>Buy &amp; go</a>\n", ""));
    // Not alone on its line: only the element.
    expect(removeElement("<p>a <b>x</b> c</p>\n", "b").html).toBe("<p>a  c</p>\n");
    expect(removeElement(PAGE, "ul").html).not.toContain("<li>");
    expect(() => removeElement(PAGE, "body")).toThrow(/cannot be removed/);
  });

  test("a CRLF file gets CRLF in an inserted fragment; a BOM stays", () => {
    const crlf = "﻿<div>\r\n<p>a</p>\r\n</div>\r\n";
    const out = insertHtml(crlf, "p", "after", "\n<p>b</p>").html;
    expect(out).toBe("﻿<div>\r\n<p>a</p>\r\n<p>b</p>\r\n</div>\r\n");
  });
});

describe("codex round 1", () => {
  test("an end tag with spaces before its `>`: the element ends after it, the next one starts at its `<`", () => {
    const html = "<p>one</p   ><p>two</p>";
    expect(removeElement(html, "p:nth-of-type(2)").html).toBe("<p>one</p   >");
    expect(insertHtml(html, "p:first-child", "after", "<hr>").html).toBe("<p>one</p   ><hr><p>two</p>");
  });

  test("unfinished fragments, an end tag of a parent, a child closed by its parent's end tag", () => {
    for (const bad of ["<!-- note", '<div title="x>', "<script>let a = 1", "</p>", "<div><span></div>"]) {
      expect(() => checkFragment(bad)).toThrow(/not a whole fragment/);
    }
    // In SVG, a tag closes itself; the same fragment in HTML is not closed.
    expect(() => checkFragment('<circle cx="3"/>', true)).not.toThrow();
    expect(() => checkFragment("</svg>", true)).toThrow(/<\/svg> has no start tag/);
    const svg = '<svg viewBox="0 0 10 10"><rect width="1"/></svg>';
    expect(insertHtml(svg, "svg", "append", '<circle cx="3"/>').html).toBe('<svg viewBox="0 0 10 10"><rect width="1"/><circle cx="3"/></svg>');
    expect(insertHtml(svg, "rect", "after", '<circle cx="3"/>').html).toBe('<svg viewBox="0 0 10 10"><rect width="1"/><circle cx="3"/></svg>');
  });

  test("one attribute named twice, CSS names as CSS reads them, a comma inside quotes, the preview's whole tag", () => {
    expect(() => editElement("<div ID=x a=y></div>", "div", { attrs: { ID: "a", id: "b" } })).toThrow(/id is given more than once/);
    expect(editElement('<p style="COLOR:red; --Gap: 1px">x</p>', "p", { style: { color: null, "--Gap": "2px" } }).html).toBe('<p style="--Gap: 2px">x</p>');
    expect(selectOne('<button aria-label="Save, then close">s</button>', '[aria-label="Save, then close"]').el.tag).toBe("button");
    expect(() => parseSelector("h1,h2")).toThrow(/no comma lists/);
    expect(editElement('<div title="a>b">x</div>', "div", { text: "y" }).preview).toBe('<div title="a>b">');
  });

  test("nested look-alikes get a selector from the top that names only them", () => {
    const html = "<div><div>inner</div></div>";
    expect(() => selectOne(html, "div")).toThrow(/- div:root:nth-of-type\(1\) \(line 1\)[^]*- div > div/);
    expect(selectOne(html, "div:root:nth-of-type(1)").el.text).toBe("inner");
    expect(selectOne(html, "div:root").el.start).toBe(0);
  });

  test("the permission check trims `file` like the tool does", async () => {
    const wt = join(tmp, "trim");
    mkdirSync(join(wt, ".git"), { recursive: true });
    const d = await decide({ mode: "auto", tool: "design_edit", args: { file: " .git/x.html ", selector: "p" }, cwd: wt, scope: wt, project: "/r" }, new PermissionRules(join(tmp, "trim-rules.json")));
    expect(d).toMatchObject({ allow: false, dangerous: true, reasons: [{ code: "git_metadata" }] });
  });
});

describe("codex round 2", () => {
  test("a void element right after an end tag with spaces keeps its own bounds", () => {
    expect(() => editElement("<i>x</i  ><img src=x>", "img", { text: "new" })).toThrow(/cannot hold text/);
    expect(removeElement("<i>x</i  ><img src=x><b>y</b>", "img").html).toBe("<i>x</i  ><b>y</b>");
  });

  test("an insertion keeps its parent on both sides: omitted end tags of the target's last child and of the fragment are written", () => {
    expect(insertHtml("<div><p>old</div>", "div", "append", "<span>new</span>").html).toBe("<div><p>old</p><span>new</span></div>");
    expect(insertHtml("<div><b>x</b></div>", "div", "prepend", "<p>new").html).toBe("<div><p>new</p><b>x</b></div>");
    expect(() => insertHtml("<textarea>a</textarea>", "textarea", "append", "<b>Hi</b>")).toThrow(/cannot hold elements.*design_edit with text/);
  });

  test("CSS comments, void end tags, a sentinel look-alike, inherited attribute names", () => {
    expect(mergeStyle("/* theme: primary */ color: red; margin: 0", { color: null })).toBe("margin: 0");
    expect(mergeStyle("color: red /* a; b */; margin: 0", { margin: "1px" })).toBe("color: red /* a; b */; margin: 1px");
    for (const bad of ["</img>", "</br>", "<cg-fragment-end></cg-fragment-end><b>"]) expect(() => checkFragment(bad)).toThrow(/not a whole fragment/);
    expect(() => selectOne("<p>Hello</p>", "[constructor]")).toThrow(/no element matches/);
  });
});

describe("release 0.7.0 review (REL-194)", () => {
  test("an insertion the browser would move elsewhere is refused with what to do instead", () => {
    // `<p>` cannot hold a `<div>`: the browser ends the paragraph before it.
    expect(() => insertHtml('<p id="intro">old</p>', "#intro", "append", "<div>new</div>")).toThrow(/the browser would move <div> out of <p[ >]/);
    expect(() => insertHtml('<p id="intro">old</p>', "#intro", "prepend", "<h2>new</h2>")).toThrow(/the browser would move <h2> out of <p[ >]/);
    expect(() => insertHtml("<p>a <span>b</span></p>", "span", "before", "<p>x</p>")).toThrow(/the browser would move <p> out of <p[ >]/);
    // The page's own elements stay where they are: a new paragraph would end the old one before its `<span>`.
    expect(() => insertHtml("<div><p>a <span>b</span></p></div>", "span", "before", "<p>x</p>")).toThrow(/would move <(p|span)>/);
    // Table parts: a `<div>` or text in a row goes before the table.
    const table = "<table><tr><td>a</td></tr></table>";
    expect(() => insertHtml(table, "tr", "append", "<div>x</div>")).toThrow(/the browser would move <div> out of <tr[ >]/);
    expect(() => insertHtml(table, "td", "after", "<div>x</div>")).toThrow(/the browser would move <div> out of <tr[ >]/);
    expect(() => insertHtml(table, "tr", "append", "loose text")).toThrow(/the browser would move text out of <tr[ >]/);
    expect(() => insertHtml("<html><head><title>t</title></head><body></body></html>", "head", "append", "<div>x</div>")).toThrow(/out of <head>/);
    expect(() => insertHtml("<svg><rect/></svg>", "svg", "append", "<div>x</div>")).toThrow(/out of <svg>/);
    // What the browser keeps where it is put.
    expect(insertHtml('<p id="intro">old</p>', "#intro", "append", " <b>new</b>").html).toBe('<p id="intro">old <b>new</b></p>');
    expect(insertHtml(table, "td", "append", "<div>x</div>").html).toBe("<table><tr><td>a<div>x</div></td></tr></table>");
    expect(insertHtml(table, "td", "after", "<td>b</td>").html).toBe("<table><tr><td>a</td><td>b</td></tr></table>");
    expect(insertHtml(table, "tr", "append", "\n  <td>c</td>").html).toBe("<table><tr><td>a</td>\n  <td>c</td></tr></table>");
    expect(insertHtml("<p>one<p>two", "p:first-child", "after", "<div>x</div>").html).toBe("<p>one</p><div>x</div><p>two");
  });

  test("codex round 1: a whole table, merged text, dropped tags, an ignored target, a no-break space", () => {
    // The browser adds a `<tbody>` of its own: the table still goes where it is put.
    expect(insertHtml("<div></div>", "div", "append", "<table><tr><td>x</td></tr></table>").html).toBe("<div><table><tr><td>x</td></tr></table></div>");
    // Text moved before the table joins the line break there.
    expect(() => insertHtml("<main>\n<table><tr><td>a</td></tr></table></main>", "tr", "append", "loose text")).toThrow(/would move text out of <tr>/);
    expect(() => insertHtml("<div></div>", "div", "append", "<td>cell</td>")).toThrow(/would drop the tag <td>/);
    expect(() => insertHtml('<div><td id="cell">x</td></div>', "#cell", "append", "<b>y</b>")).toThrow(/ignores the start tag of the selected element/);
    expect(() => insertHtml("<table><tr><td>a</td></tr></table>", "tr", "append", "&nbsp;")).toThrow(/would move text out of <tr>/);
  });

  test("codex round 1: white space around a selector, not inside a name", () => {
    const html = '<b id="9">a</b><b id="9\u00a0">b</b><b id="tail ">c</b>';
    expect(selectOne(html, "#\\39 \u00a0").el.text).toBe("b");
    expect(selectOne(html, "  #\\39  ").el.text).toBe("a");
    expect(selectOne(html, "#tail\\ ").el.text).toBe("c");
  });

  test("codex round 2: a BOM, the fragment's own nesting, neighbours of a moved target, no-break space in classes", () => {
    const bom = "\ufeff<!doctype html><html><head></head><body><p>a</p></body></html>";
    expect(insertHtml(bom, "body", "append", "<p>b</p>").html).toBe(bom.replace("</body>", "<p>b</p></body>"));
    expect(() => insertHtml("<main></main>", "main", "append", "<table><div>x</div></table>")).toThrow(/would move <div> out of the <table> it is written in/);
    expect(() => insertHtml("<main><table><div id=x>x</div></table></main>", "#x", "after", "<table><tr><td>y</td></tr></table>")).toThrow(/shows <div id="x"> at another place/);
    expect(insertHtml("<p>pre <b>x</b></p>", "b", "before", "and ").html).toBe("<p>pre and <b>x</b></p>");
    const html = '<i class="w-1/2\u00a0accent">a</i>';
    expect(() => selectOne(html, ".w-1\\/2")).toThrow(/no element matches/);
    expect(selectOne(html, ".w-1\\/2\\a0 accent").el.tag).toBe("i");
  });

  test("selectors from the preview: CSS escapes in ids and classes are read", () => {
    const html = '<div id="123"><span class="w-1/2 md:flex">a</span><span class="w-1/2">b</span></div><i id="-1">c</i>';
    // What `CSS.escape` writes for them in the preview's comments.
    expect(selectOne(html, "#\\31 23").el.tag).toBe("div");
    expect(selectOne(html, "#\\31 23 > span.w-1\\/2.md\\:flex").el.text).toBe("a");
    expect(selectOne(html, "span.w-1\\/2:nth-of-type(2)").el.text).toBe("b");
    expect(selectOne(html, "#\\31\\32\\33").el.tag).toBe("div");
    expect(selectOne(html, "#\\-1").el.tag).toBe("i");
    expect(selectOne(html, "#-\\31 ").el.tag).toBe("i");
    expect(parseSelector("[data-\\78 = y]")[0]!.compound.attrs[0]).toEqual({ name: "data-x", op: "=", value: "y" });
    expect(() => parseSelector("#a\\")).toThrow(/cannot read the selector/);
  });
});

describe("the tools", () => {
  /** A chat's drawings folder under `<home>/designs`, with one page. */
  function chatRoot(name: string): { root: string; page: string } {
    const root = join(tmp, name, "designs", "chat-1");
    mkdirSync(root, { recursive: true });
    const page = join(root, "page.html");
    writeFileSync(page, PAGE);
    return { root, page };
  }
  const chatOpts = (root: string, extra: Partial<DesignEditOptions> = {}): DesignEditOptions => ({ root: () => root, strictRoot: true, chat: true, ...extra });

  test("a chat names the file by name (`.html` added); the file changes in place, its mode kept", async () => {
    const { root, page } = chatRoot("t1");
    chmodSync(page, 0o640);
    const r = await createDesignEditTool(chatOpts(root)).execute("c1", { file: "page", selector: "h1", text: "New" });
    expect(readFileSync(page, "utf8")).toBe(PAGE.replace("Old  title", "New"));
    expect(statSync(page).mode & 0o777).toBe(0o640);
    expect(text(r)).toBe(`Edited h1 in ${page}: <h1 class=title>`);
    expect(r.details).toEqual({ action: "edit", selector: "h1", path: page, bytes: Buffer.byteLength(PAGE) - 7 });
    // No temp file is left behind.
    expect(readdirSync(root)).toEqual(["page.html"]);
  });

  test("insert and remove through the tools", async () => {
    const { root, page } = chatRoot("t2");
    const ins = await createDesignInsertTool(chatOpts(root)).execute("c1", { file: "page.html", selector: "ul", position: "append", html: "<li>Three</li>\n  " });
    expect(text(ins)).toStartWith(`Inserted append ul in ${page}: <li>Three</li>`);
    expect(ins.details.position).toBe("append");
    expect(readFileSync(page, "utf8")).toContain("<li>Two\n  </li><li>Three</li>\n  </ul>");
    const rem = await createDesignRemoveTool(chatOpts(root)).execute("c2", { file: page, selector: "img" });
    expect(text(rem)).toBe(`Removed img from ${page}: <img src="a.png" alt="A">`);
    expect(readFileSync(page, "utf8")).not.toContain("<img");
  });

  test("the selector in a tool's answer keeps an escaped space at its end (REL-194 codex round 2)", async () => {
    const { root } = chatRoot("t-escape");
    writeFileSync(join(root, "tail.html"), '<b id="tail ">c</b>');
    const r = await createDesignEditTool(chatOpts(root)).execute("c1", { file: "tail", selector: " #tail\\  ", text: "d" });
    expect(r.details.selector).toBe("#tail\\ ");
    expect(text(r)).toStartWith("Edited #tail\\  in ");
  });

  test("an ambiguous or empty selector writes nothing and says why", async () => {
    const { root, page } = chatRoot("t3");
    const tool = createDesignEditTool(chatOpts(root));
    await expect(tool.execute("c1", { file: "page", selector: "a", text: "x" })).rejects.toThrow(/design_edit: the selector "a" matches 2 elements[\s\S]*a\.btn\.primary/);
    await expect(tool.execute("c2", { file: "page", selector: "", text: "x" })).rejects.toThrow("design_edit: the selector is empty");
    await expect(tool.execute("c3", { file: "page", selector: "a.primary", attrs: { href: "/buy" } })).rejects.toThrow(/would not change/);
    expect(readFileSync(page, "utf8")).toBe(PAGE);
  });

  test("files outside the folder, other types, missing files and symbolic links out are refused", async () => {
    const { root } = chatRoot("t4");
    const outside = join(tmp, "t4", "secret.html");
    writeFileSync(outside, "<p id=s>secret</p>");
    writeFileSync(join(root, "notes.txt"), "x");
    symlinkSync(outside, join(root, "link.html"));
    const tool = createDesignRemoveTool(chatOpts(root));
    const run = (file: string) => tool.execute("c", { file, selector: "p" });
    await expect(run(outside)).rejects.toThrow("design_remove: the file is outside the session's folder");
    await expect(run("../secret.html")).rejects.toThrow(/outside the session's folder/);
    await expect(run("link.html")).rejects.toThrow(/outside the session's folder/);
    await expect(run("notes.txt")).rejects.toThrow(/only a .html or .htm file/);
    await expect(run("nope")).rejects.toThrow(/no such file/);
    await expect(run(" ")).rejects.toThrow("design_remove: `file` is empty");
    expect(readFileSync(outside, "utf8")).toBe("<p id=s>secret</p>");
    // A chat folder that is a symbolic link is not trusted as the root.
    const linked = join(tmp, "t4", "designs", "chat-2");
    symlinkSync(join(tmp, "t4"), linked);
    await expect(createDesignRemoveTool(chatOpts(linked)).execute("c", { file: "secret.html", selector: "p" })).rejects.toThrow(/no drawings folder yet/);
    expect(readFileSync(outside, "utf8")).toBe("<p id=s>secret</p>");
  });

  test("a code session: a path in the working folder, no `.html` added", async () => {
    const cwd = join(tmp, "t5");
    mkdirSync(join(cwd, "site"), { recursive: true });
    writeFileSync(join(cwd, "site", "index.html"), PAGE);
    const tool = createDesignEditTool({ root: () => cwd, strictRoot: false, chat: false });
    await tool.execute("c", { file: "site/index.html", selector: "p", style: { color: "green" } });
    expect(readFileSync(join(cwd, "site", "index.html"), "utf8")).toContain('<p style="color: green; margin:0 auto">Text</p>');
    await expect(tool.execute("c", { file: "site/index", selector: "p", style: { color: "red" } })).rejects.toThrow(/only a .html or .htm file/);
  });

  test("the linter runs after the change: its text after ours, its summary in the details", async () => {
    const { root, page } = chatRoot("t6");
    const seen: string[] = [];
    const tool = createDesignEditTool(
      chatOpts(root, {
        afterWrite: (path, html) => {
          seen.push(path);
          const lint = lintAfterWrite(path, html, "design_edit");
          return lint ? { text: lint.text, details: { lint: lint.summary, path: "ignored" } } : undefined;
        },
      }),
    );
    const r = await tool.execute("c", { file: "page", selector: "h1", text: "Lorem ipsum dolor sit amet" });
    expect(seen).toEqual([page]);
    expect(text(r)).toContain("<html-lint>");
    expect(text(r)).toContain("Fix them in the same file with design_edit");
    expect(r.details.path).toBe(page);
    expect((r.details.lint as { count: number }).count).toBeGreaterThanOrEqual(1);
    // A failing linter: the change is saved and the result says so.
    const failing = createDesignEditTool(chatOpts(root, { afterWrite: () => Promise.reject(new Error("boom")) }));
    const r2 = await failing.execute("c", { file: "page", selector: "h1", text: "Hello" });
    expect(text(r2)).toContain("The file is saved, but the check after writing failed: boom");
    expect(readFileSync(page, "utf8")).toContain("<h1 class=title>Hello</h1>");
  });

  test("a page that would grow past the limit, or a file that is not UTF-8, is not written", async () => {
    const { root, page } = chatRoot("t7");
    const tool = createDesignInsertTool(chatOpts(root, { maxBytes: PAGE.length + 5 }));
    await expect(tool.execute("c", { file: "page", selector: "ul", position: "after", html: "<p>too long</p>" })).rejects.toThrow(/more than/);
    expect(readFileSync(page, "utf8")).toBe(PAGE);
    writeFileSync(join(root, "bin.html"), Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0x3c, 0x2f, 0x70, 0x3e]));
    await expect(createDesignRemoveTool(chatOpts(root)).execute("c", { file: "bin", selector: "p" })).rejects.toThrow(/not valid UTF-8/);
  });

  test("three tools with their names", () => {
    expect(createDesignEditTools(chatOpts(tmp)).map((t) => t.name)).toEqual([DESIGN_EDIT_TOOL, "design_insert", "design_remove"]);
  });
});

describe("permissions", () => {
  const rules = () => new PermissionRules(join(tmp, `rules-${Math.random()}.json`));
  const wt = join(tmp, "perm");
  mkdirSync(join(wt, "site"), { recursive: true });

  test("a session with a folder: like edit of `file` in each mode", async () => {
    for (const tool of ["design_edit", "design_insert", "design_remove"]) {
      const call = { tool, args: { file: "site/index.html", selector: "h1" }, cwd: wt, scope: wt, project: "/repo" };
      expect(await decide({ ...call, mode: "ask" }, rules())).toEqual({ allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool } }], alwaysRules: [{ kind: "edit" }] });
      expect(await decide({ ...call, mode: "auto" }, rules())).toEqual({ allow: true });
      expect(await decide({ ...call, mode: "bypass" }, rules())).toEqual({ allow: true });
      const out = await decide({ ...call, mode: "auto", args: { file: join(tmp, "elsewhere.html"), selector: "h1" } }, rules());
      expect(out).toMatchObject({ allow: false, dangerous: true, reasons: [{ code: "outside_worktree" }] });
    }
  });

  test("a chat: never asked, like design_write, except after web content was read", async () => {
    const call = { mode: "ask" as const, tool: "design_edit", args: { file: "page", selector: "h1" }, cwd: "", scope: "", project: "chat:1", chat: true };
    expect(await decide(call, rules())).toEqual({ allow: true });
    expect(taintedCall({ tool: "design_insert" })).toBe(true);
    const taint = { code: "web_tainted", params: { kind: "fetch", domain: "example.com" } } as unknown as PermissionReason;
    expect(await decide({ ...call, mode: "auto", taint }, rules())).toEqual({ allow: false, dangerous: false, reasons: [taint] });
  });
});

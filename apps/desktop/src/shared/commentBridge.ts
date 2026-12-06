/*
 * Copyright 2026 Open Design contributors
 * Copyright 2026 Code Gremlin contributors (modifications)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Partly ported from open-design (https://github.com/nexu-io/open-design) at commit
 * 74c02fa27b57cbcc7450308eede0fa6ef01b8803: the comment bridge of apps/web/src/runtime/comment-bridge.ts (a script
 * injected into the preview: a click picker and a freehand stroke, targets posted to the parent with a selector, the
 * text up to 160 characters, the start tag up to 180 and the rect) and the stroke geometry of
 * apps/web/src/components/FileViewer.tsx (`isClosedLoop`, `pointInPolygon`, `pathIntersectsRect`, `lineIntersectsLine`).
 *
 * MODIFIED by Code Gremlin (DES-146):
 *   - any element can be picked, not only `data-od-id` / `data-screen-label` ones: a short structural selector is built
 *     (an id, classes, `:nth-of-type`) and checked to be unique;
 *   - the stroke is drawn and resolved inside the frame (open-design resolves it in the parent against the posted
 *     targets): a closed loop takes the elements inside it, an open stroke the deepest elements it crosses;
 *   - the parent asks for anchors to follow (`watch`) and the frame posts their rects on scroll, resize and changes,
 *     with a fuzzy match by tag, start tag and text after the file is replaced (open-design's anchor.ts idea);
 *   - typed messages under one namespace, accepted only from `window.parent`; the page's events are stopped only in
 *     comment mode; the hover box and the stroke live in a closed shadow root added only in comment mode;
 *   - state classes (`active`, `current`, `is-*` and the like) never go into a selector, so a deck's slide is named by
 *     its position, not by being the shown one; rects in the document (with the scroll) and the viewport width for
 *     the model;
 *   - written as one function serialized into the snapshot (no imports), no deck canvas scrolling, no comment ids;
 *   - (DES-149) the parent may ask to scroll a followed anchor into view (`reveal`), for a chip clicked in the queue;
 *   - (DES-150) `reveal` first turns a deck to the anchor's slide; a positional selector (`:nth-*`) is taken only
 *     when the element still has the saved text or start tag.
 */

// The comment bridge of the HTML preview (DES-146). Main injects it into the served snapshot only (never into the file
// on disk, never into the export or the browser copy). It runs in the page's own sandboxed frame (`allow-scripts`, an
// opaque origin), so it is no more trusted than the page: the parent checks the source and the shape of every message.

/** The namespace of every message of the bridge, both ways. */
export const BRIDGE_NS = "gremlin-comments";

/** Caps on what one message carries (the parent checks them again). */
export const BRIDGE_LIMITS = { text: 160, html: 180, selector: 400, members: 12, anchors: 200, points: 2000 } as const;

export interface BridgeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One element of a selection, as the model reads it. */
export interface BridgeMember {
  selector: string;
  tag: string;
  /** Its text, spaces collapsed, at most 160 characters. */
  text: string;
  /** The start of its HTML: the start tag, at most 180 characters. */
  html: string;
}

/** What the user picked: one element by a click, or the elements of a stroke («area»). */
export interface BridgeTarget {
  kind: "element" | "area";
  members: BridgeMember[];
  /** In the page's viewport (where the pin goes), CSS px. */
  rect: BridgeRect;
  /** In the document (the viewport rect plus the scroll), CSS px: what the model reads. */
  pageRect: BridgeRect;
  /** The page's viewport width when it was picked, CSS px: the rects hold at that width. */
  view: number;
  /** The slide (from 1) of a deck, when the element is on one. */
  slide: number | null;
}

/** An anchor the parent follows: a comment's members. */
export interface BridgeAnchor {
  id: string;
  members: BridgeMember[];
}

/** Where an anchor is now: shown (with its rect), hidden (found, not on screen: another slide, scrolled away), lost. */
export interface BridgeAnchorRect {
  id: string;
  state: "shown" | "hidden" | "lost";
  rect?: BridgeRect;
}

/** Parent -> frame. */
export type BridgeCommand =
  | { ns: typeof BRIDGE_NS; type: "mode"; on: boolean }
  | { ns: typeof BRIDGE_NS; type: "watch"; anchors: BridgeAnchor[] }
  /** Scroll a followed anchor's first element found into view (DES-149). */
  | { ns: typeof BRIDGE_NS; type: "reveal"; id: string };

/** Frame -> parent. */
export type BridgeEvent =
  | { ns: typeof BRIDGE_NS; type: "ready" }
  | { ns: typeof BRIDGE_NS; type: "pick"; target: BridgeTarget }
  | { ns: typeof BRIDGE_NS; type: "rects"; rects: BridgeAnchorRect[] }
  | { ns: typeof BRIDGE_NS; type: "escape" }
  /**
   * Escape pressed in the page outside comment mode (CNV-169): the canvas leaves the frame it entered. The page still
   * gets the key; the preview ignores it.
   */
  | { ns: typeof BRIDGE_NS; type: "exit" };

/**
 * The bridge itself. Serialized with `toString` into the page, so it must stay self-contained: no imports, no names
 * from outside, only its argument.
 */
export function commentBridge(cfg: { ns: string; limits: typeof BRIDGE_LIMITS }): void {
  "use strict";
  const w = window;
  const doc = document;
  const parent = w.parent;
  if (!parent || parent === w) return;
  const NS = cfg.ns;
  const L = cfg.limits;
  let on = false;
  let anchors: { id: string; members: { selector: string; tag: string; text: string; html: string }[] }[] = [];
  let lastPosted = "";
  let scheduled = false;
  // The pointer of a press in comment mode: where it went down and the stroke so far.
  let press: { id: number; x: number; y: number; target: Element | null; points: { x: number; y: number }[]; stroking: boolean } | null = null;
  // A press handled as a pick: the click that follows it is the bridge's too.
  let swallowClick = false;
  // The layer of the hover box and the stroke: a closed shadow root, in the document only in comment mode.
  let host: HTMLElement | null = null;
  let hoverBox: HTMLElement | null = null;
  let strokeLine: SVGPolylineElement | null = null;

  const post = (msg: Record<string, unknown>) => {
    try {
      parent.postMessage(Object.assign({ ns: NS }, msg), "*");
    } catch {
      // the parent went away
    }
  };
  const clean = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);
  const esc = (s: string) => {
    const css = (w as unknown as { CSS?: { escape?: (v: string) => string } }).CSS;
    return css && css.escape ? css.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
  };
  const isEl = (n: unknown): n is Element => !!n && (n as Node).nodeType === 1;
  const unique = (sel: string, el: Element) => {
    try {
      const all = doc.querySelectorAll(sel);
      return all.length === 1 && all[0] === el;
    } catch {
      return false;
    }
  };

  /** A short selector that finds `el` alone: an id, else tag, up to two classes and `:nth-of-type` up the tree. */
  const selectorFor = (el: Element): string => {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== doc.documentElement) {
      if (node.id) {
        const byId = "#" + esc(node.id);
        if (unique(byId, node)) {
          parts.unshift(byId);
          break;
        }
      }
      let part = esc(node.localName);
      // State classes move between elements (a deck's `active` slide): never part of a selector.
      const classes = Array.from(node.classList)
        .filter((c) => !/^(active|current|selected|visible|hidden|show|shown|open|opened|closed|past|future|present|focus|hover|enter|leave|in|out|on|off|(is|has)-.+)$/i.test(c))
        .slice(0, 2);
      for (const c of classes) part += "." + esc(c);
      const up: Element | null = node.parentElement;
      // Without a position when that is already enough, else with it.
      if (unique([part].concat(parts).join(" > "), el)) {
        parts.unshift(part);
        break;
      }
      if (up) {
        const same = Array.from(up.children).filter((c) => c.localName === node!.localName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      if (unique(parts.join(" > "), el)) break;
      node = up;
    }
    return parts.join(" > ").slice(0, L.selector);
  };
  const startTag = (el: Element) => {
    const m = (el.outerHTML || "").replace(/\s+/g, " ").match(/^<[^>]+>/);
    return m ? m[0].slice(0, L.html) : "";
  };
  const memberOf = (el: Element) => ({ selector: selectorFor(el), tag: el.localName, text: clean(el.textContent || "", L.text), html: startTag(el) });
  const rectOf = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const union = (rs: { x: number; y: number; width: number; height: number }[]) => {
    const left = Math.min(...rs.map((r) => r.x));
    const top = Math.min(...rs.map((r) => r.y));
    const right = Math.max(...rs.map((r) => r.x + r.width));
    const bottom = Math.max(...rs.map((r) => r.y + r.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  const rendered = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cv = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
    // Opacity too: a deck may hide its other slides by `opacity: 0`, still laid out (codex round 2).
    if (typeof cv === "function" && !cv.call(el, { visibilityProperty: true, opacityProperty: true })) return false;
    return true;
  };
  const onScreen = (el: Element) => {
    if (!rendered(el)) return false;
    const r = el.getBoundingClientRect();
    const vw = w.innerWidth || doc.documentElement.clientWidth;
    const vh = w.innerHeight || doc.documentElement.clientHeight;
    return r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh;
  };
  /** The deck holding `el`: its slides (an ancestor `.slide` / `[data-slide]` and its sibling slides) and which one. */
  const deckOf = (el: Element): { slides: Element[]; index: number } | null => {
    for (let n: Element | null = el; n && n !== doc.body; n = n.parentElement) {
      if (!n.matches(".slide, [data-slide], [data-screen-label]") || !n.parentElement) continue;
      const slides = Array.from(n.parentElement.children).filter((c) => c.matches(".slide, [data-slide], [data-screen-label]"));
      if (slides.length > 1) return { slides, index: slides.indexOf(n) };
    }
    return null;
  };
  /** The slide (from 1) of a deck holding `el`. */
  const slideOf = (el: Element): number | null => {
    const d = deckOf(el);
    return d ? d.index + 1 : null;
  };
  /**
   * Shows the slide holding `el` when the deck hides it (DES-150): the page's own arrow keys from the shown slide
   * (the deck keeps its counter), else the `active` class our slides template shows a slide by.
   */
  const showSlideOf = (el: Element) => {
    const d = deckOf(el);
    if (!d) return;
    // The deck's own `active` marker when it has one (a stacked deck hides the others by opacity: still laid out),
    // else what is laid out.
    const marked = () => d.slides.findIndex((s) => s.classList.contains("active"));
    const shown = () => (marked() >= 0 ? marked() === d.index : rendered(el));
    if (shown()) return;
    const current = marked() >= 0 ? marked() : d.slides.findIndex(rendered);
    if (current >= 0 && current !== d.index) {
      const key = d.index > current ? "ArrowRight" : "ArrowLeft";
      for (let i = 0; i < Math.abs(d.index - current); i++) {
        try {
          doc.dispatchEvent(new w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        } catch {
          break;
        }
      }
    }
    if (shown()) return;
    d.slides.forEach((s, i) => s.classList.toggle("active", i === d.index));
  };
  const pickable = (el: Element | null): el is Element => !!el && el !== doc.documentElement && el !== doc.body && el !== host && rendered(el);

  // Stroke geometry (from open-design's FileViewer.tsx).
  type Pt = { x: number; y: number };
  const closedLoop = (pts: Pt[]) => pts.length >= 4 && Math.hypot(pts[0]!.x - pts[pts.length - 1]!.x, pts[0]!.y - pts[pts.length - 1]!.y) <= 28;
  const inPolygon = (p: Pt, poly: Pt[]) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]!;
      const b = poly[j]!;
      if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y || Number.EPSILON) + a.x) inside = !inside;
    }
    return inside;
  };
  const crosses = (a1: Pt, a2: Pt, b1: Pt, b2: Pt) => {
    const d = (a2.x - a1.x) * (b2.y - b1.y) - (a2.y - a1.y) * (b2.x - b1.x);
    if (d === 0) return false;
    const ua = ((b2.x - b1.x) * (a1.y - b1.y) - (b2.y - b1.y) * (a1.x - b1.x)) / d;
    const ub = ((a2.x - a1.x) * (a1.y - b1.y) - (a2.y - a1.y) * (a1.x - b1.x)) / d;
    return ua >= 0 && ua <= 1 && ub >= 0 && ub <= 1;
  };
  const pathHits = (pts: Pt[], r: DOMRect) => {
    const c = [
      { x: r.left, y: r.top },
      { x: r.right, y: r.top },
      { x: r.right, y: r.bottom },
      { x: r.left, y: r.bottom },
    ];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      if (p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom) return true;
      const q = pts[i + 1];
      if (q && (crosses(p, q, c[0]!, c[1]!) || crosses(p, q, c[1]!, c[2]!) || crosses(p, q, c[2]!, c[3]!) || crosses(p, q, c[3]!, c[0]!))) return true;
    }
    return false;
  };

  /** The elements of a stroke: inside a loop the outermost ones wholly in it; else the deepest ones it crosses. */
  const strokeMembers = (pts: Pt[]): Element[] => {
    const all = Array.from(doc.body ? doc.body.querySelectorAll("*") : []).slice(0, 5000).filter((el) => el !== host && onScreen(el));
    let hit: Element[] = [];
    if (closedLoop(pts)) {
      hit = all.filter((el) => {
        const r = el.getBoundingClientRect();
        return [
          { x: r.left, y: r.top },
          { x: r.right, y: r.top },
          { x: r.right, y: r.bottom },
          { x: r.left, y: r.bottom },
        ].every((p) => inPolygon(p, pts));
      });
      hit = hit.filter((el) => !hit.some((o) => o !== el && o.contains(el)));
    }
    if (hit.length === 0) {
      hit = all.filter((el) => pathHits(pts, el.getBoundingClientRect()));
      hit = hit.filter((el) => !hit.some((o) => o !== el && el.contains(o)));
    }
    return hit.slice(0, L.members);
  };

  const targetOf = (els: Element[], kind: "element" | "area") => {
    const rect = union(els.map(rectOf));
    const sx = Math.round(w.scrollX || 0);
    const sy = Math.round(w.scrollY || 0);
    return {
      kind,
      members: els.map(memberOf),
      rect,
      pageRect: { x: rect.x + sx, y: rect.y + sy, width: rect.width, height: rect.height },
      view: Math.round(w.innerWidth || doc.documentElement.clientWidth),
      slide: slideOf(els[0]!),
    };
  };

  /**
   * The element of an anchor's member now: by its selector (same tag; a positional one only when the element still has
   * the saved text or a distinctive start tag: another element moves into an `:nth-of-type` slot when the file
   * changes, DES-150), else one of its tag with the same start tag and text, the same text, the same start tag.
   */
  const find = (m: { selector: string; tag: string; text: string; html: string }): Element | null => {
    const textOf = (el: Element) => clean(el.textContent || "", L.text);
    // A bare `<p>` names no element: its start tag alone never confirms a match when there is text to compare.
    const plain = !m.html || m.html === "<" + m.tag + ">";
    const sameText = (el: Element) => m.text !== "" && textOf(el) === m.text;
    const sameTag = (el: Element) => !!m.html && startTag(el) === m.html && (!plain || m.text === "");
    const same = () => Array.from(doc.getElementsByTagName(m.tag)).slice(0, 5000);
    const exact = () => (m.html && m.text ? same().find((el) => startTag(el) === m.html && textOf(el) === m.text) : undefined);
    try {
      const el = doc.querySelector(m.selector);
      if (el && el.localName === m.tag) {
        if (!/:nth-/.test(m.selector)) return el;
        // A positional slot may hold a sibling that shares the text or the start tag: the element with both wins
        // (codex rounds 1 and 2), else the slot's own when one of them still fits.
        const both = sameText(el) && (!m.html || startTag(el) === m.html);
        if (both) return el;
        if (sameText(el) || sameTag(el)) return exact() || el;
      }
    } catch {
      // not a selector this document takes
    }
    const all = same();
    return (
      (m.html && m.text && all.find((el) => startTag(el) === m.html && textOf(el) === m.text)) ||
      (m.text && all.find((el) => textOf(el) === m.text)) ||
      (m.html && (!plain || m.text === "") && all.find((el) => startTag(el) === m.html)) ||
      null
    );
  };

  const postRects = () => {
    scheduled = false;
    if (anchors.length === 0) return;
    const rects = anchors.map((a) => {
      const els = a.members.map(find).filter(isEl);
      if (els.length === 0) return { id: a.id, state: "lost" };
      const shown = els.filter(onScreen);
      if (shown.length === 0) return { id: a.id, state: "hidden" };
      return { id: a.id, state: "shown", rect: union(shown.map(rectOf)) };
    });
    const key = JSON.stringify(rects);
    if (key === lastPosted) return;
    lastPosted = key;
    post({ type: "rects", rects });
  };
  const schedule = () => {
    if (scheduled || anchors.length === 0) return;
    scheduled = true;
    (w.requestAnimationFrame || ((f: () => void) => w.setTimeout(f, 16)))(postRects);
  };

  const layer = () => {
    if (host) return;
    host = doc.createElement("div");
    host.setAttribute("style", "position:fixed;inset:0;pointer-events:none;z-index:2147483647;");
    const root = host.attachShadow({ mode: "closed" });
    hoverBox = doc.createElement("div");
    hoverBox.setAttribute("style", "position:fixed;display:none;border:2px solid #2f6fed;background:rgba(47,111,237,.08);border-radius:2px;box-sizing:border-box;");
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("style", "position:fixed;inset:0;width:100%;height:100%;overflow:visible;");
    strokeLine = doc.createElementNS("http://www.w3.org/2000/svg", "polyline");
    strokeLine.setAttribute("fill", "rgba(47,111,237,.08)");
    strokeLine.setAttribute("stroke", "#2f6fed");
    strokeLine.setAttribute("stroke-width", "2");
    strokeLine.setAttribute("stroke-linejoin", "round");
    svg.appendChild(strokeLine);
    root.appendChild(hoverBox);
    root.appendChild(svg);
    doc.documentElement.appendChild(host);
  };
  const dropLayer = () => {
    if (host) host.remove();
    host = hoverBox = null;
    strokeLine = null;
  };
  const hover = (el: Element | null) => {
    if (!hoverBox) return;
    if (!pickable(el)) {
      hoverBox.style.display = "none";
      return;
    }
    const r = el.getBoundingClientRect();
    hoverBox.style.display = "block";
    hoverBox.style.left = r.left + "px";
    hoverBox.style.top = r.top + "px";
    hoverBox.style.width = r.width + "px";
    hoverBox.style.height = r.height + "px";
  };
  const drawStroke = (pts: Pt[]) => {
    if (strokeLine) strokeLine.setAttribute("points", pts.map((p) => p.x + "," + p.y).join(" "));
  };

  w.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== parent) return;
    const d = e.data as { ns?: unknown; type?: unknown; on?: unknown; anchors?: unknown; id?: unknown };
    if (!d || typeof d !== "object" || d.ns !== NS) return;
    if (d.type === "mode") {
      on = d.on === true;
      press = null;
      if (on) layer();
      else dropLayer();
    } else if (d.type === "watch" && Array.isArray(d.anchors)) {
      anchors = d.anchors.slice(0, L.anchors).flatMap((a: unknown) => {
        const x = a as { id?: unknown; members?: unknown };
        if (!x || typeof x.id !== "string" || !Array.isArray(x.members)) return [];
        const members = x.members.slice(0, L.members).flatMap((m: unknown) => {
          const y = m as Record<string, unknown>;
          if (!y || typeof y.selector !== "string" || typeof y.tag !== "string") return [];
          return [{ selector: y.selector, tag: y.tag, text: typeof y.text === "string" ? y.text : "", html: typeof y.html === "string" ? y.html : "" }];
        });
        return [{ id: x.id, members }];
      });
      lastPosted = "";
      schedule();
    } else if (d.type === "reveal" && typeof d.id === "string") {
      const a = anchors.find((x) => x.id === d.id);
      const el = a ? a.members.map(find).find(isEl) : undefined;
      if (!el) return;
      showSlideOf(el);
      try {
        el.scrollIntoView({ block: "center", inline: "nearest" });
      } catch {
        // an element that cannot scroll: the pin stays where it is
      }
      lastPosted = "";
      schedule();
    }
  });

  // Comment mode takes the pointer: the page's own handlers never see a press, a click or a drag (the bridge runs
  // before the page's scripts, so its capture listeners on the window come first). Outside the mode it does nothing.
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  w.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (!on) return;
      stop(e);
      if (e.button !== 0) return;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, target: isEl(e.target) ? e.target : null, points: [{ x: Math.round(e.clientX), y: Math.round(e.clientY) }], stroking: false };
      try {
        doc.documentElement.setPointerCapture(e.pointerId);
      } catch {
        // no capture: the stroke still follows inside the page
      }
    },
    true,
  );
  w.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (!on) return;
      if (!press) {
        hover(isEl(e.target) ? e.target : null);
        return;
      }
      stop(e);
      if (!press.stroking && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) {
        press.stroking = true;
        hover(null);
      }
      if (press.stroking && press.points.length < L.points) {
        press.points.push({ x: Math.round(e.clientX), y: Math.round(e.clientY) });
        drawStroke(press.points);
      }
    },
    true,
  );
  w.addEventListener(
    "pointerup",
    (e: PointerEvent) => {
      if (!on) return;
      stop(e);
      const p = press;
      press = null;
      if (!p) return;
      swallowClick = true;
      w.setTimeout(() => (swallowClick = false), 0);
      drawStroke([]);
      if (p.stroking) {
        const els = strokeMembers(p.points);
        if (els.length === 1) post({ type: "pick", target: targetOf(els, "element") });
        else if (els.length > 1) post({ type: "pick", target: targetOf(els, "area") });
        return;
      }
      if (pickable(p.target)) post({ type: "pick", target: targetOf([p.target], "element") });
    },
    true,
  );
  w.addEventListener(
    "pointercancel",
    () => {
      press = null;
      drawStroke([]);
    },
    true,
  );
  for (const type of ["mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "dragstart", "touchstart", "touchmove", "touchend"]) {
    w.addEventListener(
      type,
      (e: Event) => {
        if (on || (type === "click" && swallowClick)) stop(e);
      },
      { capture: true, passive: false },
    );
  }
  w.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (on && e.key === "Escape") {
        stop(e);
        post({ type: "escape" });
      } else if (e.key === "Escape") post({ type: "exit" });
    },
    true,
  );

  w.addEventListener("scroll", schedule, true);
  w.addEventListener("resize", schedule);
  w.addEventListener("load", schedule);
  w.addEventListener("transitionend", schedule, true);
  w.addEventListener("animationend", schedule, true);
  doc.addEventListener("DOMContentLoaded", () => {
    schedule();
    try {
      new MutationObserver(schedule).observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {
      // no observer: scroll and resize still move the pins
    }
  });
  post({ type: "ready" });
}

/** The script tag main puts into the served snapshot. */
export function commentBridgeScript(): string {
  // `</` never ends the tag early (the code has none today; escaped all the same).
  const code = `(${commentBridge.toString()})(${JSON.stringify({ ns: BRIDGE_NS, limits: BRIDGE_LIMITS })});`.replace(/<\//g, "<\\/");
  return `<script data-gremlin-comments>${code}</script>`;
}

/**
 * The page with the bridge: right after the doctype (and comments before it) when there is one, else first, so it
 * runs before the page's own scripts and its capture listeners come first; a doctype keeps the page's standards mode.
 */
export function injectCommentBridge(html: string): string {
  const script = commentBridgeScript();
  const at = afterDoctype(html);
  return at > 0 ? html.slice(0, at) + script + html.slice(at) : script + html;
}

/**
 * Where the doctype ends (after a BOM, whitespace and comments before it), or 0 when the page opens with something
 * else. A linear scan, no regular expression over the page: it runs in main on any text.
 */
function afterDoctype(html: string): number {
  let i = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    while (i < html.length && /\s/.test(html[i]!)) i++;
    if (!html.startsWith("<!--", i)) break;
    const end = html.indexOf("-->", i + 4);
    if (end < 0) return 0;
    i = end + 3;
  }
  if (html.slice(i, i + 9).toLowerCase() !== "<!doctype") return 0;
  const close = html.indexOf(">", i);
  return close < 0 ? 0 : close + 1;
}

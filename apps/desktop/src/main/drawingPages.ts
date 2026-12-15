// A drawing in the built-in browser (BRW-158): «Открыть во встроенном браузере» of the HTML preview (DES-144) opens the
// file in a tab of the «Браузер» panel, where the user sees it at full size and the agent can read it (`browser_read`,
// `browser_console`). The isolation is the preview's, kept apart from the browser's web profile:
//
// - The page comes from a scheme of its own, `gremlin-drawing://drawing/<token>/<name>`, served only in a session of
//   its own (`DRAWING_PARTITION`, in memory). The browser's web profile has no handler for it, and a web tab never
//   navigates to anything but http(s) (`navigationAllowed`), so a site cannot reach a drawing. The agent cannot open
//   one either: `browser_navigate` refuses every scheme but http(s), in the daemon (`web_scheme`) and in main
//   (`bad_url`). The token is random and names a session's drawing main checked; the file is read again with the
//   preview's own checks (`readHtml`: inside the session's drawings root only) on every load, so a reload shows the
//   agent's last edit.
// - The page gets the preview's policy (`PREVIEW_CSP`): `sandbox allow-scripts` (an opaque origin, no popups, no forms,
//   no top navigation of other contexts) and nothing from the network.
// - WebRTC, which no policy directive covers, is stopped the way the hidden export window stops it (DES-145): UDP only
//   through a proxy (`disable_non_proxied_udp`), and the session's proxy goes nowhere. Every request of the session but
//   the drawing itself, `data:` and `blob:` is cancelled. No preload (a browser tab never has one, BRW-154): the
//   session's dead proxy holds for every frame and worker, so the preview's in-page guard (DES-147) is not needed here.
// - Main refuses every navigation the page starts (its own and its frames'), every new window, every download and every
//   permission. An address typed in the drawing's tab, or one the agent opens there, goes to a new web tab.
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { HtmlText } from "./htmlPreview";
import { PREVIEW_CSP } from "./previewScheme";

export const DRAWING_SCHEME = "gremlin-drawing";
/** The one host of the scheme: the address names the drawing in its path (`/<token>/<name>`). */
export const DRAWING_HOST = "drawing";
/** The drawing tabs' session: in memory (no `persist:`), shared with nothing else. */
export const DRAWING_PARTITION = "gremlin-drawing";
/** Drawings kept at once (all windows): the oldest is forgotten first (its tab then shows «not found» on a reload). */
export const MAX_DRAWINGS = 32;

/** Schemes a drawing tab's session may load: the drawing, and what the page makes itself. */
export const DRAWING_PROTOCOLS: ReadonlySet<string> = new Set([`${DRAWING_SCHEME}:`, "data:", "blob:"]);

/**
 * A proxy nobody listens on (as the export window's, DES-145): whatever bypasses `webRequest` (WebRTC over TCP, with
 * UDP refused by the tab's WebRTC policy) has nowhere to go.
 */
export const DEAD_PROXY = "socks5://127.0.0.1:9";

/** Whether `url` is a drawing's address (any token). */
export function isDrawingUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === `${DRAWING_SCHEME}:` && u.hostname === DRAWING_HOST;
  } catch {
    return false;
  }
}

/** What a subframe of a drawing may load: an empty or `srcdoc` document, nothing else (`frame-src 'none'` too). */
export function drawingSubframeAllowed(url: string): boolean {
  return url === "about:blank" || url === "about:srcdoc";
}

/** A file name safe in a URL path segment (the tab and the agent see it). */
function segment(name: string): string {
  const base = basename(name) || "drawing.html";
  return encodeURIComponent(base).slice(0, 200) || "drawing.html";
}

interface Drawing {
  owner: string;
  sessionId: string;
  path: string;
}

export class DrawingPages {
  /** Token -> drawing, oldest first. */
  private readonly byToken = new Map<string, Drawing>();

  /** `read`: the checked text of a session's drawing (`readHtml` on the session's drawings root). */
  constructor(private readonly read: (sessionId: string, path: string) => Promise<HtmlText>) {}

  /**
   * The address of `path` of session `sessionId` for `owner` (a window): the same address again for the same drawing,
   * so its tab is found and reloaded instead of opening another. `path` is the checked real path (`readHtml`).
   */
  put(owner: string, sessionId: string, path: string): string {
    for (const [token, d] of this.byToken) {
      if (d.owner === owner && d.sessionId === sessionId && d.path === path) return this.urlOf(token, d);
    }
    while (this.byToken.size >= MAX_DRAWINGS) this.byToken.delete(this.byToken.keys().next().value!);
    const token = randomUUID();
    const d = { owner, sessionId, path };
    this.byToken.set(token, d);
    return this.urlOf(token, d);
  }

  /** Forgets the drawings of owners starting with `prefix` (a window that closed). */
  dropOwners(prefix: string): void {
    for (const [token, d] of this.byToken) if (d.owner.startsWith(prefix)) this.byToken.delete(token);
  }

  /** The answer for a request of the scheme: the drawing read now, with the preview's policy; 404 otherwise. */
  async respond(url: string): Promise<Response> {
    const d = this.drawingOf(url);
    const r = d ? await this.read(d.sessionId, d.path).catch(() => null) : null;
    // The file must still be the one named (a path that resolves elsewhere now is not served).
    if (!d || !r || !r.ok || r.path !== d.path) return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "content-security-policy": PREVIEW_CSP } });
    return new Response(r.html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PREVIEW_CSP,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  }

  private urlOf(token: string, d: Drawing): string {
    return `${DRAWING_SCHEME}://${DRAWING_HOST}/${token}/${segment(d.path)}`;
  }

  private drawingOf(url: string): Drawing | null {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (u.protocol !== `${DRAWING_SCHEME}:` || u.hostname !== DRAWING_HOST || u.search) return null;
    const m = /^\/([0-9a-f-]{36})\/[^/]+$/.exec(u.pathname);
    const d = m ? this.byToken.get(m[1]!) : undefined;
    return d && u.pathname.endsWith(`/${segment(d.path)}`) ? d : null;
  }
}

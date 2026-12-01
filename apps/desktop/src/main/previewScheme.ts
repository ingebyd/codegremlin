// Where the preview's frame loads its page from (DES-144): `gremlin-preview://<token>/`, a scheme of its own. A
// `srcdoc` frame would inherit the app page's Content Security Policy (`script-src 'self'`), which blocks the inline
// scripts of a self-contained page (a deck's arrow keys). The scheme serves a snapshot of the text main read and
// checked, under a random token, with its own policy: `sandbox allow-scripts` again in the header (an opaque origin
// even if the frame's attribute were lost), and no network: a drawing is self-contained (DES-142's rule, DES-143's
// lint), so its inline scripts, styles and `data:` / `blob:` resources load, nothing from another host, and its
// scripts cannot send the page anywhere. «Открыть в браузере» shows it with its external resources. The app page's
// policy stays as it is, plus `frame-src` for this scheme. WebRTC, which no directive here covers, is taken away by the
// window's preload (DES-147, `previewFrameGuard.ts`).
import { randomUUID } from "node:crypto";

export const PREVIEW_SCHEME = "gremlin-preview";

/** Snapshots kept at once (each at most `HTML_PREVIEW_MAX_BYTES`): one per open preview, a few to spare. */
export const MAX_SNAPSHOTS = 8;

/**
 * The preview page's own policy: sandboxed to scripts (no same origin, no top navigation, popups, forms, modals), and
 * nothing from the network.
 */
export const PREVIEW_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  "img-src data: blob:",
  "font-src data: blob:",
  "media-src data: blob:",
  "worker-src blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * The policy of the app window's preview frame (DES-147): the same, and Trusted Types required, so a `javascript:` URL
 * in a nested frame's empty document (which no preload reaches) never runs; the frame's own documents get a pass-through
 * default policy from the preload (`previewFrameGuard.ts`). The hidden export window has no preload: it keeps
 * `PREVIEW_CSP`, and its own isolation (DES-145).
 */
export const PREVIEW_FRAME_CSP = `${PREVIEW_CSP}; require-trusted-types-for 'script'`;

const urlOf = (token: string) => `${PREVIEW_SCHEME}://${token}/`;

export class PreviewSnapshots {
  /** `policy`: the page's `Content-Security-Policy`. */
  constructor(private readonly policy: string = PREVIEW_CSP) {}

  /** Token -> text; `owner` (a window and a file) keeps one snapshot each. Oldest first. */
  private readonly byToken = new Map<string, { owner: string; html: string }>();
  /** Owner -> the ticket of its snapshot kept now (DES-150): an older read never replaces a newer one. */
  private readonly ticketOf = new Map<string, number>();
  private lastTicket = 0;

  /**
   * A ticket for a read about to start, taken before the file is read: reads are ticketed in the order they were asked,
   * whatever order they finish in.
   */
  ticket(): number {
    return ++this.lastTicket;
  }

  /**
   * Keeps `html` for `owner` (replacing its last one) and returns the URL the frame loads. A read that started before
   * the one whose snapshot is kept (`ticket` older) keeps nothing and gets the newer snapshot's URL: a stale read
   * finishing late never retires the page the frame shows (DES-150).
   */
  put(owner: string, html: string, ticket: number = this.ticket()): string {
    const kept = this.ticketOf.get(owner);
    if (kept !== undefined && ticket < kept) {
      for (const [token, s] of this.byToken) if (s.owner === owner) return urlOf(token);
    }
    for (const [token, s] of this.byToken) if (s.owner === owner) this.byToken.delete(token);
    while (this.byToken.size >= MAX_SNAPSHOTS) {
      const [token, s] = this.byToken.entries().next().value!;
      this.byToken.delete(token);
      this.ticketOf.delete(s.owner);
    }
    const token = randomUUID();
    this.byToken.set(token, { owner, html });
    this.ticketOf.set(owner, Math.max(ticket, kept ?? 0));
    return urlOf(token);
  }

  /** Forgets the snapshots of owners starting with `prefix` (a window that closed). */
  dropOwners(prefix: string): void {
    for (const [token, s] of this.byToken) if (s.owner.startsWith(prefix)) this.byToken.delete(token);
    for (const owner of this.ticketOf.keys()) if (owner.startsWith(prefix)) this.ticketOf.delete(owner);
  }

  /** The answer for a request of the scheme: the snapshot of its token, or 404. */
  respond(url: string): Response {
    let token = "";
    try {
      const u = new URL(url);
      if (u.protocol === `${PREVIEW_SCHEME}:` && (u.pathname === "/" || u.pathname === "")) token = u.hostname;
    } catch {
      // not a URL of the scheme
    }
    const snap = token ? this.byToken.get(token) : undefined;
    if (!snap) return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response(snap.html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": this.policy,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  }
}

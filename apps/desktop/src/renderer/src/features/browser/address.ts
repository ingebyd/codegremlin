// The address bar of the built-in browser (BRW-154): what the user typed becomes an http(s) address, or a search on
// the user's SearXNG when one is set (settings, «Web»), else nothing (the bar then says to type an address). Main
// checks the address again (`webUrl`) whatever the page sends.
import { webUrl } from "../../../../shared/webUrl";

/** Hosts on this computer or the local network: plain http, as a dev server serves them. */
const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[^\s/:?#]+\.(?:localhost|local|test))(?::\d{1,5})?(?:[/?#]|$)/i;

/** A host, maybe with a port and a path: `example.com`, `localhost:3000/app`, `[::1]:8080`. */
const HOST_LIKE = /^(?:localhost|\[[0-9a-f:]+\]|[^\s/:?#.]+(?:\.[^\s/:?#.]+)+)(?::\d{1,5})?(?:[/?#]\S*)?$/i;

/** The SearXNG search for `query` on the instance at `searxng`, or null when there is no usable instance. */
export function searchUrl(query: string, searxng: string | null | undefined): string | null {
  const base = searxng ? webUrl(searxng) : null;
  if (!base) return null;
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/search`;
  url.search = "";
  url.hash = "";
  url.searchParams.set("q", query);
  return url.href;
}

/** What to load for the text of the address bar: an http(s) address, a search, or null. */
export function resolveAddress(input: string, searxng: string | null | undefined): string | null {
  const text = input.trim();
  if (!text) return null;
  // With a scheme: only http(s) loads (a `file:`, a `javascript:` never does).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return webUrl(text);
  if (!/\s/.test(text) && HOST_LIKE.test(text)) {
    const href = webUrl(`${LOCAL_HOST.test(text) ? "http" : "https"}://${text}`);
    if (href) return href;
  }
  // Another scheme without `//` (`mailto:`, `data:`, `javascript:`): not an address to open, and never sent to the search.
  if (/^[a-z][a-z0-9+.-]*:\S/i.test(text)) return null;
  return searchUrl(text, searxng);
}

/** What the address bar shows for a loaded address: as it is, without the trailing `/` of a bare origin. */
export function displayAddress(url: string): string {
  try {
    const u = new URL(url);
    if (u.pathname === "/" && !u.search && !u.hash) return `${u.protocol}//${u.host}`;
  } catch {
    // Not a URL: shown as it is.
  }
  return url;
}

/** A short name for a tab without a title: the host, else the address. */
export function tabName(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

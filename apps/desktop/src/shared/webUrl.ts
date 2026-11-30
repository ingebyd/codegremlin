// A link of a web result (WEB-136): the renderer asks main to open it in the system's browser. Only an absolute
// http or https URL without a login in it goes there; anything else (a `file:`, a `javascript:`, an app scheme) is
// never opened. Shared: main checks it again whatever the renderer sent.

/** The URL as the browser gets it, or null when it is not an http(s) address to open. */
export function webUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.href;
}

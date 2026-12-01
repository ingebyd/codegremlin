// What every document inside the HTML preview's frame gets before its own scripts (DES-147). The page's policy
// (`previewScheme.ts`) already keeps it off the network for requests: fetch, XHR, WebSocket, EventSource, beacons,
// pings, images, styles, fonts, prefetch, workers' requests. WebRTC is not a request: no CSP directive covers it in our
// Electron (Chromium ignores `webrtc 'block'`), and a peer connection reaches STUN over UDP and TURN over TCP on its
// own. So its constructors go, in the frame and in every document nested in it (a `srcdoc` frame is a new document
// with fresh globals): the app's preload runs this in the main world of each subframe of the app window
// (`nodeIntegrationInSubFrames`), before any script of the page.
//
// One kind of document gets no preload: the initial empty document of a nested frame, where a `javascript:` URL would
// run with the globals intact. The frame's policy requires Trusted Types (`require-trusted-types-for 'script'`), which
// makes such a URL a script assignment: allowed only through a default policy, and that empty document has none. The
// documents that do run this get a default policy that lets everything through (or applies the page's own default),
// so a page's own `innerHTML`, `eval` and workers work as before. A blob worker inherits the policy but gets no default
// policy (no preload runs in workers): there `importScripts`, `eval` and `new Function` with plain strings are refused.

/** Constructors that open a network path of their own (`RTCIceTransport` is constructible behind a flag). */
export const BLOCKED_GLOBALS = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCIceTransport"] as const;

/**
 * Runs in the page's main world (`contextBridge.executeInMainWorld` serializes it): self-contained, takes its names as
 * an argument. Each name becomes `undefined`, not configurable and not writable: the page cannot put it back.
 */
export function previewFrameGuard(names: readonly string[]): void {
  type Rule = (input: string, ...rest: unknown[]) => unknown;
  type Factory = { createPolicy(name: string, rules?: Record<string, unknown>): unknown; defaultPolicy?: unknown };
  const w = globalThis as unknown as Record<string, unknown> & { trustedTypes?: Factory };
  for (const name of names) {
    try {
      Object.defineProperty(w, name, { value: undefined, writable: false, enumerable: false, configurable: false });
    } catch {
      // already locked (a second run in the same document)
    }
  }
  const tt = w.trustedTypes;
  if (!tt || tt.defaultPolicy) return;
  // The default policy is ours, and it lets everything through. A page that registers its own default (a sanitizer)
  // gets ours back with its rules in it: a document has one default policy, and the page's still applies.
  const kinds = ["createHTML", "createScript", "createScriptURL"] as const;
  const page: Partial<Record<(typeof kinds)[number], Rule>> = {};
  let claimed = false;
  const via =
    (kind: (typeof kinds)[number]): Rule =>
    (input, ...rest) => {
      const rule = page[kind];
      // Once the page has its default, a conversion it left out is refused, as its own policy would.
      return rule ? rule(input, ...rest) : claimed ? null : input;
    };
  try {
    const ours = tt.createPolicy("default", { createHTML: via("createHTML"), createScript: via("createScript"), createScriptURL: via("createScriptURL") });
    const create = tt.createPolicy;
    Object.defineProperty(tt, "createPolicy", {
      value: function createPolicy(name: string, rules?: Record<string, unknown>) {
        if (name !== "default") return create.call(tt, name, rules);
        if (claimed) throw new TypeError("Policy with name \"default\" already exists.");
        claimed = true;
        for (const kind of kinds) if (typeof rules?.[kind] === "function") page[kind] = rules[kind] as Rule;
        return ours;
      },
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    // no Trusted Types here
  }
}

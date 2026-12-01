// Scrollbars of the built-in browser's pages (BRW-163): the app's own bars (POLISH-089, renderer
// `styles/scrollbars.css` and the `--scrollbar-*` tokens) instead of Chromium's wide white ones.
//
// The style is an injected style sheet, never a node of the page: the agent's reads (the tree, the text, the page's own
// `document.styleSheets`) stay what the site made. A site that styles its bars keeps them: its rules
// (`::-webkit-scrollbar` of its own, in a cascade layer or not, `scrollbar-color`, `scrollbar-width`) win over these.
// The colors follow the app's theme through
// `prefers-color-scheme`, which every page sees as `nativeTheme.themeSource` (POLISH-116), so a switch of the theme
// repaints the bars of every open page without a reload.
//
// Web pages (the browser's profile) get it from a tiny extension with one content style sheet: every page and every
// frame, on every load, from the very start of the document, the sign-in popups too. A drawing (BRW-158) is no web
// address an extension may match: its tab inserts the same sheet after each load (`WindowBrowser`).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The app's bar (tokens.css: `--scrollbar-w`, `--scrollbar-inset`). */
const WIDTH = "8px";
const INSET = "2px";
/**
 * The thumb (tokens.css: `--scrollbar-thumb`, `--scrollbar-thumb-hover`), dark theme then light. `edge` is the
 * browser's own: a 1px ring of the opposite tone inside the pill, so the thumb stays visible on a page whatever its
 * background (a white site in the dark theme, a dark one in the light theme); the app's panels need none.
 */
export const SCROLLBAR_COLORS = {
  dark: { thumb: "#ffffff40", hover: "#ffffff66", edge: "#00000059" },
  light: { thumb: "#18181b40", hover: "#18181b66", edge: "#ffffff73" },
} as const;

/**
 * The style sheet: the rules of the renderer's `scrollbars.css` with the tokens filled in. A content style sheet of an
 * extension is an author one, not a user one: its rules sit in a layer of their own, declared before any of the page's,
 * so every rule of the site wins over them, in a layer of its own or not.
 */
export const SCROLLBAR_CSS = `@layer gremlin-scrollbars {
  ::-webkit-scrollbar {
    width: ${WIDTH};
    height: ${WIDTH};
    background: transparent;
  }
  ::-webkit-scrollbar-track,
  ::-webkit-scrollbar-track-piece,
  ::-webkit-scrollbar-corner {
    background: transparent;
    border: 0;
  }
  ::-webkit-scrollbar-button {
    display: none;
  }
  ::-webkit-scrollbar-thumb {
    min-height: 24px;
    min-width: 24px;
    border: ${INSET} solid transparent;
    border-radius: ${WIDTH};
    background: ${SCROLLBAR_COLORS.dark.thumb};
    background-clip: padding-box;
    box-shadow: inset 0 0 0 1px ${SCROLLBAR_COLORS.dark.edge};
  }
  ::-webkit-scrollbar-thumb:hover,
  ::-webkit-scrollbar-thumb:active {
    background: ${SCROLLBAR_COLORS.dark.hover};
    background-clip: padding-box;
  }
  @media (prefers-color-scheme: light) {
    ::-webkit-scrollbar-thumb {
      background: ${SCROLLBAR_COLORS.light.thumb};
      background-clip: padding-box;
      box-shadow: inset 0 0 0 1px ${SCROLLBAR_COLORS.light.edge};
    }
    ::-webkit-scrollbar-thumb:hover,
    ::-webkit-scrollbar-thumb:active {
      background: ${SCROLLBAR_COLORS.light.hover};
      background-clip: padding-box;
    }
  }
}
`;

/** The extension's file of the style sheet. */
const CSS_FILE = "scrollbars.css";

/**
 * The extension's manifest: one content style sheet on every web page and its frames (an empty or `srcdoc` frame
 * too), from the start of the document. No script, no permission, nothing a page can reach.
 */
export function scrollbarManifest(): object {
  return {
    manifest_version: 3,
    name: "Code Gremlin scrollbars",
    version: "1.0.0",
    content_scripts: [{ matches: ["<all_urls>"], css: [CSS_FILE], all_frames: true, match_about_blank: true, match_origin_as_fallback: true, run_at: "document_start" }],
  };
}

/** The part of `Session` this needs. */
export interface ScrollbarSessionLike {
  extensions: { loadExtension(path: string): Promise<unknown> };
}

/**
 * Writes the extension into `dir` (anew each run: the app's style, never an older one) and loads it into the browser's
 * profile. Resolves once the profile has it; a failure only leaves Chromium's own bars, so it is logged, never thrown.
 */
export async function setupBrowserScrollbars(ses: ScrollbarSessionLike, dir: string): Promise<void> {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(scrollbarManifest(), null, 2)}\n`);
    writeFileSync(join(dir, CSS_FILE), SCROLLBAR_CSS);
    await ses.extensions.loadExtension(dir);
  } catch (err) {
    console.error("cannot set up the browser's scrollbars:", err);
  }
}

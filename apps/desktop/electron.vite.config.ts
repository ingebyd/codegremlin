import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

/**
 * Content Security Policy for the built renderer. Not in dev: the React refresh preamble is an
 * inline script. `connect-src` allows the daemon WebSocket on 127.0.0.1; `frame-src` the preview's snapshots.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:*",
  // The HTML preview (DES-144): its frame loads snapshots from a scheme of its own, with the page's own policy.
  "frame-src gremlin-preview:",
].join("; ");

function csp(): Plugin {
  return {
    name: "csp",
    apply: "build",
    transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CSP }, injectTo: "head-prepend" }],
  };
}

/**
 * Lists the modules whose code is in the emitted chunks (tree-shaken ones are left out) in
 * `out/inputs/<name>.json`, for the third-party notices (scripts/third-party-notices.ts, REL-130): absolute
 * file paths, and the bundler's virtual modules (such as its runtime helpers) as `\0<id>`. CSS files count
 * as emitted: their code goes into the CSS asset, not into a chunk. Not packed: electron-builder.yml leaves
 * `out/inputs` out of the app.
 */
function bundledInputs(name: string): Plugin {
  return {
    name: "bundled-inputs",
    apply: "build",
    generateBundle(_options, bundle) {
      const ids: string[] = [];
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const [id, m] of Object.entries(chunk.modules)) if (m.renderedLength > 0) ids.push(id);
      }
      for (const id of this.getModuleIds()) if (/\.css($|\?)/.test(id)) ids.push(id);
      const clean = ids.map((id) => (id.startsWith("\0") ? id : id.split("?")[0]!)).filter((id) => id.startsWith("\0") || isAbsolute(id));
      const dir = resolve(import.meta.dirname, "out/inputs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, `${name}.json`), `${JSON.stringify([...new Set(clean)].sort(), null, 1)}\n`);
    },
  };
}

export default defineConfig({
  main: {
    build: {
      outDir: "out/main",
      // The daemon client (CHIP-029: main's own connection for notifications) is a workspace package of
      // TypeScript sources: bundled into main, not loaded from node_modules at run time.
      externalizeDeps: { exclude: ["@code-gremlin/client"] },
      // Electron's own module, not known to the bundler (updaterWindows.ts).
      rollupOptions: { external: ["original-fs"] },
    },
    plugins: [bundledInputs("main")],
  },
  preload: {
    build: {
      outDir: "out/preload",
      // Sandboxed preloads must be CommonJS.
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
    },
    plugins: [bundledInputs("preload")],
  },
  renderer: {
    root: "src/renderer",
    resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
    build: { outDir: "out/renderer" },
    plugins: [react(), csp(), bundledInputs("renderer")],
  },
});

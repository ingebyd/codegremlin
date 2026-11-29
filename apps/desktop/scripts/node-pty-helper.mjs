// node-pty 1.1.0 (PANEL-094) ships N-API prebuilds that load in Electron without a rebuild, but its macOS
// `spawn-helper` comes out of the tarball without the executable bit, and every spawn then fails with
// "posix_spawnp failed". Run from this package's postinstall: sets the bit on the prebuilt helpers.
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
let root;
try {
  root = dirname(require.resolve("node-pty/package.json"));
} catch {
  process.exit(0);
}
for (const dir of [join(root, "prebuilds"), join(root, "build")]) {
  if (!existsSync(dir)) continue;
  for (const sub of readdirSync(dir)) {
    for (const helper of [join(dir, sub, "spawn-helper"), join(dir, "spawn-helper")]) {
      if (existsSync(helper)) chmodSync(helper, 0o755);
    }
  }
}

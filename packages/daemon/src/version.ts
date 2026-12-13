// The app's version for `cli --version` (CLI-234): the compiled daemon gets it from scripts/compile.ts as a constant;
// run from the repo it is read from apps/desktop/package.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Set by `bun build --compile` (`define`); not defined when the daemon runs from its sources. */
declare const __GREMLIN_VERSION__: string | undefined;

export function appVersion(): string {
  if (typeof __GREMLIN_VERSION__ === "string") return __GREMLIN_VERSION__;
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../../apps/desktop/package.json"), "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string") return pkg.version;
  } catch {
    // Not in the repo: no version to tell.
  }
  return "unknown";
}

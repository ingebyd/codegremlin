// What the app looks at before anything else runs (WIN-249): starts that are not for the user, and what the Windows build
// wrote into the app about itself.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROBE_ARGUMENT, QUIT_ARGUMENT } from "@code-gremlin/client/node";

/** `--probe=<file>`: writes the version there and ends. That Windows started this program with all its libraries is the answer. */
export function answerProbe(argv: readonly string[], version: string, exit: (code: number) => void = process.exit): void {
  const file = argv.find((a) => a.startsWith(PROBE_ARGUMENT))?.slice(PROBE_ARGUMENT.length);
  if (!file) return;
  try {
    writeFileSync(file, version);
  } catch {
    return exit(1);
  }
  exit(0);
}

/** `--quit-app`: the installer wants the running app to end, as a person would end it. */
export const asksToQuit = (argv: readonly string[]): boolean => argv.includes(QUIT_ARGUMENT);

export interface PackagedManifest {
  /** The id Windows knows the app by. */
  appUserModelId?: string;
  /** A build for checks: it takes updates from the address in UPDATE_API_ENV. Never in a release. */
  testBuild?: boolean;
}

/** The marks in the packed package.json at `appPath`; empty without one. */
export function packagedManifest(appPath: string | null): PackagedManifest {
  if (!appPath) return {};
  try {
    const { appUserModelId, testBuild } = JSON.parse(readFileSync(join(appPath, "package.json"), "utf8")) as Record<string, unknown>;
    return { ...(typeof appUserModelId === "string" ? { appUserModelId } : {}), ...(testBuild === true ? { testBuild } : {}) };
  } catch {
    return {};
  }
}

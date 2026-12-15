// Compiles the daemon into one executable per target (`bun build --compile`) for the packaged app:
// `dist/<target>/code-gremlin-daemon`. `arm64` and `x64` are macOS, as electron-builder names them: the app ships for
// Apple Silicon only, so arm64 is the default; x64 is built only when asked for, never packaged. `win-x64` is Windows
// (WIN-245), cross-compiled on the Mac: `dist/win-x64/code-gremlin-daemon.exe`.
// The `script` sandbox worker is a second entry point: the daemon starts it by its path in the bundle
// (src/tools/sandbox-host.ts). Next to the binary, `bundled-inputs.json` lists the absolute paths of every
// source file the bundler put into it: scripts/third-party-notices.ts reads it (REL-130). The main entry is src/bin.ts:
// the daemon with no arguments, the CLI with `cli <args>` (CLI-234); the binary for this Mac's architecture must answer
// `cli --version` with the app's version, or the build fails. Usage: `bun scripts/compile.ts [arm64] [x64] [win-x64]` (arm64 by default).
import { readFileSync } from "node:fs";
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";

/** Bun's target, the file name, whether the result is a Mach-O that needs a signature, and its version. */
const TARGETS = {
  arm64: { bun: "bun-darwin-arm64", file: "code-gremlin-daemon", sign: true, version: macVersion },
  x64: { bun: "bun-darwin-x64", file: "code-gremlin-daemon", sign: true, version: macVersion },
  // Baseline: the plain build needs AVX2, which some processors that run Windows 11 lack.
  "win-x64": { bun: "bun-windows-x64-baseline", file: "code-gremlin-daemon.exe", sign: false, version: windowsVersion },
} as const;
type Arch = keyof typeof TARGETS;
const ARCHES = Object.keys(TARGETS) as Arch[];

/**
 * The Mistral SDK traces through OpenTelemetry, an optional peer that is not installed, by a dynamic
 * import in try/catch. The bundler pulls that module into the executable, where its import of
 * `@opentelemetry/api` would fail at startup; this stub throws on import instead, so the SDK takes its
 * "no tracing" branch.
 */
const noTracing: BunPlugin = {
  name: "no-mistral-tracing",
  setup(build) {
    build.onLoad({ filter: /@mistralai[\\/]mistralai[\\/].*[\\/]extra[\\/]observability[\\/](otel|telemetry)\.js$/ }, () => ({
      contents: 'throw new Error("OpenTelemetry is not bundled");',
      loader: "js",
    }));
  },
};

const root = join(import.meta.dir, "..");
const desktop = join(root, "../../apps/desktop");
/** The app's version, built into the binary for `cli --version` and daemon.json: macOS, then Windows, which has its own. */
function macVersion(): string {
  return (JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")) as { version: string }).version;
}
function windowsVersion(): string {
  // A test build of the Windows app (apps/desktop/scripts/win-build.ts) has the version asked for.
  const version = process.env.CODE_GREMLIN_WIN_TEST || (Bun.YAML.parse(readFileSync(join(desktop, "electron-builder.win.yml"), "utf8")) as { extraMetadata?: { version?: unknown } }).extraMetadata?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) throw new Error(`no version of the Windows app in electron-builder.win.yml: ${String(version)}`);
  return version;
}
const asked = process.argv.slice(2);
for (const a of asked) {
  if (!(ARCHES as readonly string[]).includes(a)) {
    console.error(`unknown target: ${a} (expected ${ARCHES.join(" or ")})`);
    process.exit(2);
  }
}
const arches = (asked.length ? asked : ["arm64"]) as readonly Arch[];

for (const arch of arches) {
  const target = TARGETS[arch];
  const version = target.version();
  const outDir = join(root, "dist", arch);
  rmSync(outDir, { recursive: true, force: true });
  const outfile = join(outDir, target.file);
  const result = await Bun.build({
    entrypoints: [join(root, "src/bin.ts"), join(root, "src/tools/sandbox-worker.ts")],
    define: { __GREMLIN_VERSION__: JSON.stringify(version) },
    // No `.env` or `bunfig.toml` from the folder the app was started in: the daemon takes its
    // environment (GREMLIN_HOME among it) from the app only.
    compile: { target: target.bun, outfile, autoloadDotenv: false, autoloadBunfig: false },
    plugins: [noTracing],
    metafile: true,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    console.error(`daemon build for ${arch} failed`);
    process.exit(1);
  }
  // Input paths in the metafile are relative to the working directory of the build.
  const inputs = Object.keys(result.metafile?.inputs ?? {}).map((p) => resolve(p)).sort();
  if (inputs.length === 0) {
    console.error(`daemon build for ${arch} reported no inputs`);
    process.exit(1);
  }
  writeFileSync(join(outDir, "bundled-inputs.json"), `${JSON.stringify(inputs, null, 1)}\n`);
  // The build appends the bundle to Bun's executable, which leaves its signature invalid: a Mac that
  // checks the downloaded app rejects such a binary. Re-sign ad hoc (no identity needed) and verify.
  for (const args of !target.sign ? [] : [["--force", "--sign", "-", outfile], ["--verify", "--strict", outfile]]) {
    const sign = Bun.spawnSync(["/usr/bin/codesign", ...args], { stdout: "inherit", stderr: "inherit" });
    if (sign.exitCode !== 0) {
      console.error(`codesign ${args[0]} of the ${arch} daemon failed`);
      process.exit(1);
    }
  }
  // The CLI entry answers without Bun or the repo (CLI-234). Only a binary this Mac can run is checked.
  if (arch === process.arch) {
    const run = Bun.spawnSync([outfile, "cli", "--version"], { cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "/" } });
    const answer = run.stdout.toString().trim();
    if (run.exitCode !== 0 || !answer.startsWith(`code-gremlin ${version} `)) {
      console.error(`the ${arch} daemon does not answer \`cli --version\` (exit ${run.exitCode}): ${answer}${run.stderr.toString()}`);
      process.exit(1);
    }
    console.log(`cli --version: ${answer}`);
  }
  console.log(`daemon ${version} for ${arch}: ${outfile}`);
}

// Compiles the daemon into one executable per macOS architecture (`bun build --compile`) for the
// packaged app: `dist/<arch>/code-gremlin-daemon`, `<arch>` as electron-builder names it. The app ships
// for Apple Silicon only, so arm64 is the default; x64 is built only when asked for, never packaged.
// The `script` sandbox worker is a second entry point: the daemon starts it by its path in the bundle
// (src/tools/sandbox-host.ts). Next to the binary, `bundled-inputs.json` lists the absolute paths of every
// source file the bundler put into it: scripts/third-party-notices.ts reads it (REL-130). The main entry is src/bin.ts:
// the daemon with no arguments, the CLI with `cli <args>` (CLI-234); the binary for this Mac's architecture must answer
// `cli --version` with the app's version, or the build fails. Usage: `bun scripts/compile.ts [arm64] [x64]` (arm64 by default).
import { readFileSync } from "node:fs";
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";

const ARCHES = ["arm64", "x64"] as const;
type Arch = (typeof ARCHES)[number];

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
/** The app's version (apps/desktop/package.json), built into the binary for `cli --version`. */
const version = (JSON.parse(readFileSync(join(root, "../../apps/desktop/package.json"), "utf8")) as { version: string }).version;
const asked = process.argv.slice(2);
for (const a of asked) {
  if (!(ARCHES as readonly string[]).includes(a)) {
    console.error(`unknown architecture: ${a} (expected ${ARCHES.join(" or ")})`);
    process.exit(2);
  }
}
const arches = (asked.length ? asked : ["arm64"]) as readonly Arch[];

for (const arch of arches) {
  const outDir = join(root, "dist", arch);
  rmSync(outDir, { recursive: true, force: true });
  const outfile = join(outDir, "code-gremlin-daemon");
  const result = await Bun.build({
    entrypoints: [join(root, "src/bin.ts"), join(root, "src/tools/sandbox-worker.ts")],
    define: { __GREMLIN_VERSION__: JSON.stringify(version) },
    // No `.env` or `bunfig.toml` from the folder the app was started in: the daemon takes its
    // environment (GREMLIN_HOME among it) from the app only.
    compile: { target: `bun-darwin-${arch}`, outfile, autoloadDotenv: false, autoloadBunfig: false },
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
  for (const args of [["--force", "--sign", "-", outfile], ["--verify", "--strict", outfile]]) {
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
  console.log(`daemon for ${arch}: ${outfile}`);
}

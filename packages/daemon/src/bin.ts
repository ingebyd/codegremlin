// Entry of the compiled daemon (scripts/compile.ts, `Resources/daemon/code-gremlin-daemon` in the app). With no
// arguments, as the app starts it, it is the daemon (index.ts); `code-gremlin-daemon cli <args>` is the command-line
// client (cli.ts, CLI-234), so the CLI works without Bun or the repository; `terminal <folder> <program> <args>` holds
// a shell of the app's terminal on Windows (platform/windows-terminal.ts, WIN-247); `setup ...` installs and updates the app
// there (platform/windows-setup.ts, WIN-249). Each side is imported only when chosen:
// the daemon's module starts the daemon as it loads.
import { basename, resolve } from "node:path";

// On Windows the same file also has the name `gremlin.exe` (WIN-249): the command of a terminal, with the arguments as they are.
const asCommand = /^gremlin(\.exe)?$/i.test(basename(process.execPath));
const [command, ...rest] = asCommand ? ["cli", ...process.argv.slice(2)] : process.argv.slice(2);
if (command === "cli") {
  const { main } = await import("./cli.ts");
  // exitCode, not exit(): exit() drops output still buffered for a slow pipe.
  process.exitCode = await main(rest, { baseDir: process.cwd() });
} else if (command === "setup") {
  const [{ runSetup }, { gremlinHome }] = await Promise.all([import("./platform/windows-setup.ts"), import("./store.ts")]);
  process.exit(
    await runSetup(rest, resolve(gremlinHome())).catch((err: unknown) => {
      console.log(err instanceof Error ? err.message : err);
      return 1;
    }),
  );
} else if (command === "terminal") {
  const { runTerminal } = await import("./platform/windows-terminal.ts");
  process.exit(
    await runTerminal(rest).catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      return 1;
    }),
  );
} else {
  await import("./index.ts");
}

export {};

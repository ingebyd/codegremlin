// Entry of the compiled daemon (scripts/compile.ts, `Resources/daemon/code-gremlin-daemon` in the app). With no
// arguments, as the app starts it, it is the daemon (index.ts); `code-gremlin-daemon cli <args>` is the command-line
// client (cli.ts, CLI-234), so the CLI works without Bun or the repository. Each side is imported only when chosen:
// the daemon's module starts the daemon as it loads.
const [command, ...rest] = process.argv.slice(2);
if (command === "cli") {
  const { main } = await import("./cli.ts");
  // exitCode, not exit(): exit() drops output still buffered for a slow pipe.
  process.exitCode = await main(rest, { baseDir: process.cwd() });
} else {
  await import("./index.ts");
}

export {};

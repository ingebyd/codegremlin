// What programs the daemon starts do not get from its environment (WIN-247). Node APIs only: the app's terminal uses it too.

/**
 * The daemon's own variables. With the token a command could talk to the daemon as a client does and answer its own
 * permission requests. `gremlin` in a command finds the daemon through `daemon.json`; GREMLIN_HOME stays for that.
 * This keeps the token out of plain sight, no more: `daemon.json` has it too. A command that names that file gets a
 * question (it is outside the worktree); a script the user let run may read it, as any file of the user.
 */
export const DAEMON_VARIABLES = ["GREMLIN_TOKEN", "GREMLIN_PORT", "GREMLIN_ALLOWED_ORIGINS", "GREMLIN_IDLE_EXIT_MS"] as const;

/** They change what bash does with a text, and the permission check reads the text without them. */
const BASH_VARIABLES = ["CDPATH", "GLOBIGNORE", "SHELLOPTS", "BASHOPTS"];
/**
 * On Windows also the files bash reads first and how MSYS changes arguments and paths. On macOS the files stay: people
 * load their toolchain there.
 */
const WINDOWS_VARIABLES = ["BASH_ENV", "ENV", "MSYS", "MSYS_NO_PATHCONV", "MSYS2_ARG_CONV_EXCL"];

/** `env` without `names`; on Windows a name counts in any case. */
function without(env: NodeJS.ProcessEnv, names: readonly string[], windows: boolean, functions = false): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const name = windows ? key.toUpperCase() : key;
    if (value === undefined || names.includes(name) || (functions && name.startsWith("BASH_FUNC_"))) continue;
    out[key] = value;
  }
  return out;
}

/** The environment of a program that is no command of the agent (git, the terminal tab, `${VAR}` of MCP servers). */
export const programEnv = (env: NodeJS.ProcessEnv = process.env, windows = process.platform === "win32") => without(env, DAEMON_VARIABLES, windows);

/** The environment of the agent's commands and dev servers. */
export const commandEnv = (env: NodeJS.ProcessEnv = process.env, windows = process.platform === "win32") =>
  without(env, [...DAEMON_VARIABLES, ...BASH_VARIABLES, ...(windows ? WINDOWS_VARIABLES : [])], windows, true);

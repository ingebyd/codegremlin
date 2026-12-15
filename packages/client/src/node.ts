// Node-only helpers for Electron main (not for the page): the drawings' folder and safe path rules of the daemon
// (DES-144), so main and the daemon agree on them.
export { DESIGNS_DIR, designRoot, designsDir, isDesignFile, resolveDesignPath, strictDesignRoot, type DesignPath, type DesignPathError } from "@code-gremlin/daemon/src/design-path.ts";
// The daemon start lock (CLI-234): the app and the CLI take the same one, so one daemon runs at a time.
export { START_LOCK, startLockHolder, takeStartLock, type StartLock } from "@code-gremlin/daemon/src/start-lock.ts";
// What differs between the systems (WIN-245): how a daemon is asked to stop, how a file is replaced, what a path means.
export { platform as hostPlatform, type DaemonTarget } from "@code-gremlin/daemon/src/platform/index.ts";
// Git for Windows and the environment of its bash (WIN-247): the app's terminal runs the same shell as the agent.
export { envValue, gitBashEnv, gitForWindows, GIT_FOR_WINDOWS_URL, GIT_MISSING_TEXT, type GitForWindows } from "@code-gremlin/daemon/src/platform/windows-git.ts";
export { programEnv } from "@code-gremlin/daemon/src/platform/command-env.ts";
export { migrateBeforeLock } from "@code-gremlin/daemon/src/migrate-home.ts";

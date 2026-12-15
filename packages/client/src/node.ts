// Node-only helpers for Electron main (not for the page): the drawings' folder and safe path rules of the daemon
// (DES-144), so main and the daemon agree on them.
export { DESIGNS_DIR, designRoot, designsDir, isDesignFile, resolveDesignPath, strictDesignRoot, type DesignPath, type DesignPathError } from "@code-gremlin/daemon/src/design-path.ts";
// The daemon start lock (CLI-234): the app and the CLI take the same one, so one daemon runs at a time.
export { START_LOCK, startLockHolder, takeStartLock, type StartLock } from "@code-gremlin/daemon/src/start-lock.ts";
export { migrateBeforeLock } from "@code-gremlin/daemon/src/migrate-home.ts";

// Node-only helpers for Electron main (not for the page): the drawings' folder and safe path rules of the daemon
// (DES-144), so main and the daemon agree on them.
export { DESIGNS_DIR, designRoot, designsDir, isDesignFile, resolveDesignPath, strictDesignRoot, type DesignPath, type DesignPathError } from "@code-gremlin/daemon/src/design-path.ts";

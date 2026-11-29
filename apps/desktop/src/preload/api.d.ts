import type { AgentApi } from "../shared/api";

declare global {
  interface Window {
    /** Set by the preload in Electron; absent in a plain browser (vitest, the stand in a browser). */
    agent?: AgentApi;
  }
}

export {};

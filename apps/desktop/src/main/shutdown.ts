// What main does at quit (DES-150): stops what runs and waits for everything that must finish before `app.quit()`,
// the browser's snapshots of the HTML preview (DES-144) included: a copy of a private page never outlives the app.

export interface ShutdownSteps {
  /** Stopped at once (timers, watchers). */
  stop: Array<(() => void) | undefined>;
  /** Waited for; a failure of one never stops the others or the quit. */
  wait: Array<() => Promise<unknown>>;
}

/** Runs the steps; settles once every waited step has settled. */
export function runShutdown(steps: ShutdownSteps): Promise<void> {
  for (const s of steps.stop) s?.();
  return Promise.allSettled(steps.wait.map((w) => Promise.resolve().then(w))).then(() => undefined);
}

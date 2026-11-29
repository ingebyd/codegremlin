import type { ModelsProbe } from "./models.ts";

/**
 * Default poll period while a client is connected. `GET /v1/models` is a cheap JSON listing that
 * never loads a model (llama.app keeps `status.value: unloaded`), so one request per 5 s costs
 * nothing, and the dot next to the model turns red or green within about 5 s of a change.
 */
export const DEFAULT_MODEL_POLL_MS = 5000;

export interface ModelMonitorOptions {
  /** One look at the model server. A throw counts as offline. */
  probe: () => Promise<ModelsProbe>;
  /** Called with the new state whenever a probe finds something different from the last one. */
  onChange: (state: ModelsProbe) => void;
  /** Poll period while active. Default `DEFAULT_MODEL_POLL_MS`. */
  intervalMs?: number;
}

/**
 * Keeps the last known state of the model server (online, models, loaded flags). Polls only while
 * active (the server makes it active while at least one client is connected), one probe at a
 * time: concurrent `refresh()` calls share the probe in flight. The next poll is due `intervalMs`
 * after the last probe of any origin.
 */
export class ModelMonitor {
  private last: ModelsProbe | null = null;
  private lastKey = "";
  private inFlight: Promise<ModelsProbe> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private stopped = false;
  private readonly intervalMs: number;

  constructor(private readonly opts: ModelMonitorOptions) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_MODEL_POLL_MS;
  }

  /** Last probe result, null before the first one. */
  get state(): ModelsProbe | null {
    return this.last;
  }

  /** Probes now (or joins the probe in flight) and resolves with the fresh state. */
  refresh(): Promise<ModelsProbe> {
    if (this.inFlight) return this.inFlight;
    const run = (async () => {
      let next: ModelsProbe;
      try {
        next = await this.opts.probe();
      } catch {
        next = { online: false, models: [] };
      }
      const key = JSON.stringify(next);
      const changed = key !== this.lastKey;
      this.last = next;
      this.lastKey = key;
      if (changed && !this.stopped) {
        try {
          this.opts.onChange(next);
        } catch (err) {
          console.error("model state listener failed:", err);
        }
      }
      return next;
    })();
    this.inFlight = run;
    void run.finally(() => {
      if (this.inFlight === run) this.inFlight = null;
      this.schedule();
    });
    return run;
  }

  /**
   * A probe that starts after this call: waits for one in flight (it may have asked before a change the
   * caller just made, such as a model load) and then probes again.
   */
  async refreshAfter(): Promise<ModelsProbe> {
    for (;;) {
      const joined = this.inFlight;
      if (!joined) return this.refresh();
      await joined.catch(() => {});
      // Its cleanup runs before this continuation; a probe started since then began after the call.
      if (this.inFlight !== joined) return this.inFlight ?? this.refresh();
    }
  }

  /** Starts or stops polling. Turning it on does not probe at once: the caller usually just did. */
  setActive(active: boolean): void {
    if (this.stopped || this.active === active) return;
    this.active = active;
    if (active) this.schedule();
    else this.clearTimer();
  }

  /** Stops polling for good; later probes still resolve but report no changes. */
  stop(): void {
    this.stopped = true;
    this.active = false;
    this.clearTimer();
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.active || this.stopped || this.inFlight) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, this.intervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

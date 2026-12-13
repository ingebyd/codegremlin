// CLI-234: a daemon the CLI started stops after a while with no client and no work.
import { expect, test } from "bun:test";
import { HEADLESS_IDLE_MS } from "./cli-daemon.ts";
import { parseIdleExit, watchIdle } from "./idle-exit.ts";

test("GREMLIN_IDLE_EXIT_MS: a positive whole number of milliseconds, else no idle exit", () => {
  expect(parseIdleExit("600000")).toBe(600000);
  for (const raw of [undefined, "", "0", "-5", "1.5", "soon"]) expect(parseIdleExit(raw)).toBeNull();
});

/** A fake clock: `advance` moves time and fires the interval at each of its due points. */
function fakeClock() {
  let t = 0;
  let tick: (() => void) | null = null;
  let period = 0;
  let next = 0;
  return {
    now: () => t,
    every(fn: () => void, ms: number) {
      tick = fn;
      period = ms;
      next = t + ms;
      return () => {
        tick = null;
      };
    },
    advance(ms: number) {
      const end = t + ms;
      while (tick && next <= end) {
        t = next;
        next += period;
        tick();
      }
      t = end;
    },
    get running() {
      return tick !== null;
    },
  };
}

test("the headless timeout is 30 minutes (user decision 2026-12-13)", () => {
  expect(HEADLESS_IDLE_MS).toBe(30 * 60_000);
});

test("idle for 30 minutes: stops once; a client or a running turn starts the time again (fake clock)", () => {
  const clock = fakeClock();
  let clients = 0;
  let busy = false;
  let idle = 0;
  const stop = watchIdle({
    timeoutMs: HEADLESS_IDLE_MS,
    clients: () => clients,
    busy: () => busy,
    onIdle: () => idle++,
    now: clock.now,
    every: (fn, ms) => clock.every(fn, ms),
  });
  try {
    // A client connected for an hour keeps it alive.
    clients = 1;
    clock.advance(60 * 60_000);
    expect(idle).toBe(0);
    // A running turn or chip with no client keeps it alive too.
    clients = 0;
    busy = true;
    clock.advance(60 * 60_000);
    expect(idle).toBe(0);
    // The work ends: 29 minutes later it is still up.
    busy = false;
    clock.advance(29 * 60_000);
    expect(idle).toBe(0);
    // A client comes and goes: the idle time starts again from there.
    clients = 1;
    clock.advance(60_000);
    clients = 0;
    clock.advance(29 * 60_000);
    expect(idle).toBe(0);
    clock.advance(60_000);
    expect(idle).toBe(1);
    expect(clock.running).toBe(false);
    clock.advance(60 * 60_000);
    expect(idle).toBe(1);
  } finally {
    stop();
  }
});

test("stop cancels the watch before the timeout", () => {
  const clock = fakeClock();
  let idle = 0;
  const stop = watchIdle({ timeoutMs: 1000, clients: () => 0, busy: () => false, onIdle: () => idle++, now: clock.now, every: (fn, ms) => clock.every(fn, ms) });
  stop();
  clock.advance(10_000);
  expect(idle).toBe(0);
});

test("a client that came and went between two checks starts the idle time again (fake clock)", () => {
  const clock = fakeClock();
  let seen = 0;
  let idle = 0;
  const stop = watchIdle({
    timeoutMs: HEADLESS_IDLE_MS,
    clients: () => 0,
    lastClientAt: () => seen,
    busy: () => false,
    onIdle: () => idle++,
    now: clock.now,
    every: (fn, ms) => clock.every(fn, ms),
  });
  try {
    clock.advance(29 * 60_000 + 30_000);
    // A short `cli --list`: in and out within one check interval, 30 s before the deadline.
    seen = clock.now();
    // Thirty minutes from that client, not from the start: still up at 59 min, down at the first check after 59.5.
    clock.advance(29 * 60_000 + 30_000);
    expect(idle).toBe(0);
    clock.advance(60_000);
    expect(idle).toBe(1);
  } finally {
    stop();
  }
});

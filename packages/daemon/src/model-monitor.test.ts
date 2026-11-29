import { describe, expect, test } from "bun:test";
import { ModelMonitor } from "./model-monitor.ts";
import type { ModelsProbe } from "./models.ts";
import { deferred } from "./testing/fake-llm.ts";

const ONLINE: ModelsProbe = { online: true, models: [{ id: "m", contextWindow: 1 }] };
const OFFLINE: ModelsProbe = { online: false, models: [] };

describe("ModelMonitor", () => {
  test("concurrent refreshes share one probe; onChange fires only on a change", async () => {
    let probes = 0;
    const gate = deferred();
    const changes: ModelsProbe[] = [];
    const monitor = new ModelMonitor({
      probe: async () => {
        probes++;
        await gate.promise;
        return ONLINE;
      },
      onChange: (s) => changes.push(s),
    });
    expect(monitor.state).toBeNull();
    const [a, b] = [monitor.refresh(), monitor.refresh()];
    gate.resolve();
    expect(await a).toEqual(ONLINE);
    expect(await b).toEqual(ONLINE);
    expect(probes).toBe(1);
    await monitor.refresh();
    expect(probes).toBe(2);
    expect(changes).toEqual([ONLINE]);
    expect(monitor.state).toEqual(ONLINE);
  });

  test("refreshAfter never joins a probe that started before it: it waits and asks again", async () => {
    let probes = 0;
    let answer = ONLINE;
    const gate = deferred();
    const monitor = new ModelMonitor({
      probe: async () => {
        probes++;
        const seen = answer;
        if (probes === 1) await gate.promise;
        return seen;
      },
      onChange: () => {},
    });
    const old = monitor.refresh();
    // The server changes after the first probe asked.
    answer = OFFLINE;
    const fresh = monitor.refreshAfter();
    gate.resolve();
    expect(await old).toEqual(ONLINE);
    expect(await fresh).toEqual(OFFLINE);
    expect(probes).toBe(2);
    // Nothing in flight: one probe.
    expect(await monitor.refreshAfter()).toEqual(OFFLINE);
    expect(probes).toBe(3);
  });

  test("a probe that throws counts as offline", async () => {
    const changes: ModelsProbe[] = [];
    let fail = false;
    const monitor = new ModelMonitor({
      probe: async () => {
        if (fail) throw new Error("boom");
        return ONLINE;
      },
      onChange: (s) => changes.push(s),
    });
    await monitor.refresh();
    fail = true;
    expect(await monitor.refresh()).toEqual(OFFLINE);
    expect(changes).toEqual([ONLINE, OFFLINE]);
  });

  test("polls only while active and never after stop", async () => {
    let probes = 0;
    const monitor = new ModelMonitor({ probe: async () => (probes++, ONLINE), onChange: () => {}, intervalMs: 5 });
    await Bun.sleep(30);
    expect(probes).toBe(0);
    monitor.setActive(true);
    while (probes < 3) await Bun.sleep(5);
    monitor.setActive(false);
    await Bun.sleep(10);
    const paused = probes;
    await Bun.sleep(30);
    expect(probes).toBe(paused);
    monitor.setActive(true);
    while (probes < paused + 2) await Bun.sleep(5);
    monitor.stop();
    await Bun.sleep(10);
    const stopped = probes;
    monitor.setActive(true);
    await Bun.sleep(30);
    expect(probes).toBe(stopped);
  });
});

// DaemonClient's model profile commands and state (SPEC 4.3, CONN-036), against a real daemon.
import { afterEach, describe, expect, test } from "bun:test";
import { DaemonClient } from "./client.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await d?.stop();
  await home?.dispose();
  d = home = undefined;
});

async function connect() {
  home = await makeHome();
  d = await startDaemon(home);
  return async () => {
    const c = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(c);
    c.start();
    await waitFor(c, (s) => s.connection.status === "connected", "connected");
    return c;
  };
}

describe("profiles in the client", () => {
  test("init fills the state; get shows defaults; set and reset resolve and every client's state follows", async () => {
    const client = await connect();
    const a = await client();
    const b = await client();
    expect(a.getState().profiles).toEqual({ loaded: true, list: [] });

    const view = await a.getProfile("local", "fake-model");
    expect(view).toMatchObject({ connectionId: "local", modelId: "fake-model", profile: {}, defaults: { maxTokens: 8192, editMode: "edit", reasoning: false, temperature: null } });
    expect(view.defaults?.compat.chat).toMatchObject({ supportsDeveloperRole: false });

    const set = await a.setProfile("local", "fake-model", { editMode: "write", temperature: 0.5 });
    expect(set.profile).toEqual({ editMode: "write", temperature: 0.5 });
    await waitFor(b, (s) => s.profiles.list.length === 1, "b sees the profile");
    expect(b.getState().profiles.list[0]).toEqual({ connectionId: "local", modelId: "fake-model", profile: { editMode: "write", temperature: 0.5 } });
    expect(await a.listProfiles()).toHaveLength(1);

    expect((await a.resetProfile("local", "fake-model")).profile).toEqual({});
    await waitFor(b, (s) => s.profiles.list.length === 0, "b sees it go");
  });

  test("failures reject with the command and the daemon's code; without a link at once", async () => {
    const client = await connect();
    const c = await client();
    await expect(c.setProfile("local", "m", { maxTokens: -1 })).rejects.toMatchObject({ command: "profiles.set", error: { code: "profile_invalid", params: { field: "maxTokens" } } });
    await expect(c.getProfile("ghost", "m")).rejects.toMatchObject({ command: "profiles.get", error: { code: "unknown_connection", params: { id: "ghost" } } });
    c.stop();
    await expect(c.resetProfile("local", "m")).rejects.toMatchObject({ command: "profiles.reset", error: { code: "not_connected" } });
    await expect(c.listProfiles()).rejects.toMatchObject({ command: "profiles.list", error: { code: "not_connected" } });
  });
});

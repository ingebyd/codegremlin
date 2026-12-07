// DaemonClient and session roles (ROLE-186): the roles from `init`, `setRole` between turns with its transcript line,
// the refusal for a small model, `create` with a role (an older daemon: `protocol.test.ts`).
import { afterEach, expect, test } from "bun:test";
import { DaemonClient, supportsRoles, supportsRoleSwitch } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
let c: DaemonClient | undefined;

afterEach(async () => {
  c?.stop();
  await d?.stop();
  await home?.dispose();
  c = undefined;
  d = undefined;
  home = undefined;
});

/** A daemon whose model has a 32K window (`browserTools`) or an 8K one. */
async function connect(large: boolean): Promise<DaemonClient> {
  home = await makeHome();
  d = await startDaemon(home, 0, undefined, { toolGroups: true, ...(large ? { browserTools: true } : {}) });
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return c;
}

const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

test("the roles come with `init`; setRole between turns applies at once with a `roleChange` line", async () => {
  const client = await connect(true);
  expect(supportsRoles(client.getState().protocol)).toBe(true);
  expect(client.getState().roles?.map((r) => r.id)).toEqual(["companion", "coder", "orchestrator", "reviewer", "pm", "designer"]);
  d!.llm.reply({ text: ["hi"] });
  const id = await client.create({ cwd: home!.project, prompt: "hi", inPlace: true });
  await waitFor(client, (s) => session(s, id)?.status === "done", "done");
  expect(session(client.getState(), id)?.role).toBe("coder");
  expect(await client.setRole(id, "reviewer")).toEqual({ role: "reviewer", pending: false });
  await waitFor(client, (s) => session(s, id)?.role === "reviewer", "the role");
  await client.open(id);
  const t = await waitFor(client, (s) => s.transcript?.messages.some((m) => m.role === "roleChange") === true, "the line");
  expect(t.transcript!.messages.find((m) => m.role === "roleChange")).toMatchObject({ from: "coder", to: "reviewer", reason: "user" });
  await expect(client.setRole(id, "companion")).rejects.toMatchObject({ command: "setRole", error: { code: "role_unavailable", params: { reason: "session_kind" } } });
});

test("a small model: create with a large role and setRole are refused with the reason", async () => {
  const client = await connect(false);
  await expect(client.create({ cwd: home!.project, prompt: "hi", inPlace: true, role: "orchestrator" })).rejects.toMatchObject({
    command: "create",
    error: { code: "role_unavailable", params: { role: "orchestrator", reason: "small_model", window: 8192, minWindow: 32768 } },
  });
  d!.llm.reply({ text: ["hi"] });
  const id = await client.create({ cwd: home!.project, prompt: "hi", inPlace: true });
  await waitFor(client, (s) => session(s, id)?.status === "done", "done");
  await expect(client.setRole(id, "reviewer")).rejects.toMatchObject({ error: { code: "role_unavailable", params: { reason: "small_model" } } });
});

test("the agent asks for a wider role (ROLE-197): the request on the session, Yes and No by roleSwitchReply", async () => {
  const client = await connect(false);
  expect(supportsRoleSwitch(client.getState().protocol)).toBe(true);
  d!.llm.reply({ toolCalls: [{ name: "role_switch", args: { role: "coder", reason: "the plan is approved" } }] }, { text: ["coding next"] });
  const id = await client.create({ cwd: home!.project, prompt: "build it", inPlace: true, role: "pm", permissionMode: "bypass" });
  const asked = await waitFor(client, (s) => session(s, id)?.status === "waiting" && session(s, id)?.roleSwitchRequest !== undefined, "the ask");
  const req = session(asked, id)!.roleSwitchRequest!;
  expect(req).toMatchObject({ from: "pm", to: "coder", reason: "the plan is approved" });
  await client.roleSwitchReply(id, req.id, "yes");
  await waitFor(client, (s) => session(s, id)?.status === "done" && session(s, id)?.role === "coder", "coder");
  expect(session(client.getState(), id)?.roleSwitchRequest).toBeUndefined();
  await client.open(id);
  const t = await waitFor(client, (s) => s.transcript?.messages.some((m) => m.role === "roleChange") === true, "the line");
  expect(t.transcript!.messages.find((m) => m.role === "roleChange")).toMatchObject({ from: "pm", to: "coder", reason: "agent", agentReason: "the plan is approved" });
  // The same answer again is taken (the daemon answers this client alone); the other one is gone.
  await client.roleSwitchReply(id, req.id, "yes");
  await expect(client.roleSwitchReply(id, req.id, "no")).rejects.toMatchObject({ command: "roleSwitchReply", error: { code: "role_switch_request_gone" } });

  d!.llm.reply({ toolCalls: [{ name: "role_switch", args: { role: "pm", reason: "plan more" } }] }, { toolCalls: [{ name: "role_switch", args: { role: "coder", reason: "back to code" } }] }, { text: ["staying"] });
  client.prompt(id, "plan, then code");
  const again = await waitFor(client, (s) => session(s, id)?.roleSwitchRequest !== undefined, "the second ask");
  const second = session(again, id)!.roleSwitchRequest!;
  expect(second).toMatchObject({ from: "pm", to: "coder", reason: "back to code" });
  await client.roleSwitchReply(id, second.id, "no");
  await waitFor(client, (s) => session(s, id)?.status === "done", "done");
  // The stricter pick (PM) stands: No only refused the wider one.
  expect(session(client.getState(), id)?.role).toBe("pm");
});

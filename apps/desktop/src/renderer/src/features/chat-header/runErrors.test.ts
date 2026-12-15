// The line of a failed stop or resume (GUI-031): which failures of the client get one.
import type { DaemonClient } from "@code-gremlin/client";
import { afterEach, expect, test } from "vitest";
import { useRunErrors, watchRunErrors } from "./runErrors";

afterEach(() => useRunErrors.setState({ errors: new Map() }));

test("a resume the user's own stop dropped before it began shows no failure, another one does (REL-242)", () => {
  let state = { errors: [] as unknown[], sessions: [{ id: "s1", status: "stopped" }] };
  let notify = () => {};
  const client = { getState: () => state, subscribe: (f: () => void) => ((notify = f), () => {}) } as unknown as DaemonClient;
  watchRunErrors(client);
  state = { ...state, errors: [{ id: 1, command: "resume", sessionId: "s1", error: { code: "aborted" } }] };
  notify();
  expect(useRunErrors.getState().errors.size).toBe(0);
  state = { ...state, errors: [...state.errors, { id: 2, command: "resume", sessionId: "s1", error: { code: "internal" } }] };
  notify();
  expect(useRunErrors.getState().errors.get("s1")).toMatchObject({ command: "resume", error: { code: "internal" } });
});

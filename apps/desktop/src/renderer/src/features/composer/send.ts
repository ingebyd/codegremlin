// `prompt` reports no success; a command it could not even send (no ready socket) lands in the
// client's `errors` as `not_connected` right away. Callers keep the text in that case, so a message
// is never dropped before it left the app.
import type { DaemonClient } from "@code-gremlin/client";

/** Sends `text` to the session; false when the client had no connection to send it on. */
export function sendPrompt(client: DaemonClient, sessionId: string, text: string): boolean {
  const before = client.getState().errors;
  client.prompt(sessionId, text);
  const after = client.getState().errors;
  if (after === before) return true;
  const seen = new Set(before.map((e) => e.id));
  return !after.some((e) => !seen.has(e.id) && e.command === "prompt" && e.sessionId === sessionId && e.error.code === "not_connected");
}


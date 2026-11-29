// The CONN-046 bench against a stand-in server: no live model.
import { expect, test } from "bun:test";
import { baseHistory, loadFixture, runScenario } from "./run.ts";

function sse(events: unknown[]): string {
  return events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
}

test("the history is long, the start of a session's requests stays, pinned runs send the session's slot", async () => {
  const seen: Record<string, any>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, any>;
      seen.push(body);
      return new Response(
        sse([
          { choices: [{ index: 0, delta: { reasoning_content: "x" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 90 } } },
          "[DONE]",
        ]),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    // Files of the repository, well over 15k tokens' worth of text (about 4 characters a token).
    for (const s of ["A", "B"] as const) expect(JSON.stringify(await baseHistory(s)).length).toBeGreaterThan(60_000);
    const url = `http://127.0.0.1:${server.port}/v1`;
    const free = await runScenario(url, "m", "alternating", false, 2, { quiet: true });
    expect(free.map((r) => `${r.session}${r.turn}`)).toEqual(["A0", "B0", "A1", "B1", "A2", "B2"]);
    expect(free.every((r) => r.cachedTokens === 90 && r.promptTokens === 100 && !r.error)).toBe(true);
    expect(seen.every((b) => b.id_slot === undefined)).toBe(true);
    // Each request of a session starts with the whole previous one.
    const a = seen.filter((b) => b.messages[1].content.includes("Session A"));
    for (let i = 1; i < a.length; i++) expect(JSON.stringify(a[i]!.messages).startsWith(JSON.stringify(a[i - 1]!.messages).slice(0, -1))).toBe(true);
    seen.length = 0;
    const pinned = await runScenario(url, "m", "parallel", true, 1, { quiet: true });
    expect(pinned).toHaveLength(4);
    for (const b of seen) expect(b.id_slot).toBe(b.messages[1].content.includes("Session A") ? 0 : 1);
    // Each session starts with its own mark: the other session's turn 0 shares no cached start with it.
    const starts = new Set(seen.map((b) => (b.messages[0].content as string).split("\n")[0]));
    expect(starts.size).toBe(2);
    // One fixture for every run: the same files, the same digest.
    expect((await loadFixture()).sha256).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    server.stop(true);
  }
});

test("an error inside the stream or a stream without a token is a failed sample, not a fast one", async () => {
  let call = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      await req.json();
      call++;
      // An error event, a stream without a token, a token then the end of the connection, then answers.
      const body =
        call === 1
          ? sse([{ error: { message: "slot unavailable" } }])
          : call === 2
            ? sse([{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"])
            : call === 3
              ? sse([{ choices: [{ index: 0, delta: { content: "o" } }] }])
              : sse([{ choices: [{ index: 0, delta: { content: "ok" } }] }, "[DONE]"]);
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    const results = await runScenario(`http://127.0.0.1:${server.port}/v1`, "m", "alternating", false, 2, { quiet: true });
    expect(results.map((r) => [r.session, r.turn, Number.isNaN(r.ttftMs), r.error ?? null])).toEqual([
      ["A", 0, true, expect.stringContaining("slot unavailable")],
      ["B", 0, true, "no token in the stream"],
      ["A", 1, true, "stream ended before the reply did"],
      ["B", 1, false, null],
      ["A", 2, false, null],
      ["B", 2, false, null],
    ]);
  } finally {
    server.stop(true);
  }
});

// REL-195: a reused transcript row follows what changed in it (the release 0.7.0 codex review, items 8 and 9).
import { describe, expect, it } from "vitest";
import { reuseItems, type TranscriptItem } from "./model";

describe("reuseItems (REL-195)", () => {
  it("takes a waiting user row whose images lost their data (item 8)", () => {
    const row = (data?: string): TranscriptItem => ({
      kind: "waiting",
      key: "waiting-1-0",
      item: { kind: "user", key: "waiting-1-0-m", text: "look", images: [{ name: "a.png", mimeType: "image/png", bytes: 3, ...(data ? { data } : {}) }] },
    });
    const first = [row("AAAA")];
    const next = reuseItems(first, [row()]);
    expect(next[0]).not.toBe(first[0]);
    expect(JSON.stringify(next[0])).not.toContain("AAAA");
    // The same images: the row is kept.
    const again = [row()];
    expect(reuseItems(next, again)[0]).toBe(next[0]);
  });

  it("takes a user row whose images changed", () => {
    const row = (images?: { name: string }[]): TranscriptItem => ({
      kind: "user",
      key: "m0",
      text: "hi",
      ...(images ? { images: images.map((i) => ({ ...i, mimeType: "image/png", bytes: 1, data: "x" })) } : {}),
    });
    expect(reuseItems([row()], [row([{ name: "a.png" }])])[0]).toEqual(row([{ name: "a.png" }]));
    const one = [row([{ name: "a.png" }])];
    expect(reuseItems(one, [row([{ name: "b.png" }])])[0]).not.toBe(one[0]);
  });

  it("keeps a user row whose image only came again as a new string: the base64 is never compared (codex round 1)", () => {
    const row = (data: string): TranscriptItem => ({ kind: "user", key: "m0", text: "hi", images: [{ name: "a.png", mimeType: "image/png", bytes: 3, data }] });
    const first = [row("AAAA")];
    expect(reuseItems(first, [row("AAAA")])[0]).toBe(first[0]);
  });

  it("takes a tool progress row that became done (item 9)", () => {
    const row = (done?: boolean): TranscriptItem => ({ kind: "toolProgress", key: "m1-tool-0", call: { index: 0, name: "write", bytes: 120, path: "a.ts", ...(done ? { done } : {}) } });
    const first = [row()];
    const next = reuseItems(first, [row(true)]);
    expect(next[0]).not.toBe(first[0]);
    expect((next[0] as Extract<TranscriptItem, { kind: "toolProgress" }>).call.done).toBe(true);
    expect(reuseItems(next, [row(true)])[0]).toBe(next[0]);
  });
});

import { describe, expect, it, vi } from "vitest";
import { highlight, resolveLanguage } from "./highlight";

const RESUME = `export async function resumeSession(id: string) {
  const snap = await store.latestSnapshot(id);
  return runtime.attach(snap, { replay: "tail" });
}`;

/**
 * Color runs as design.pen draws them: one text per color, a space belongs to the run before it
 * (spaces have no visible color).
 */
function runs(code: string, lang: string) {
  // No time limit: these tests check colors, not how fast this machine tokenizes (POLISH-154).
  return highlight(code, lang, 0).map((line) => {
    const out: [string, string][] = [];
    for (const t of line) {
      const color = (t.color ?? "").replace(/^var\(--code-(.*)\)$/, "$1");
      for (const ch of t.content) {
        const last = out.at(-1);
        if (last && (last[1] === color || ch === " ")) last[0] += ch;
        else out.push([ch, color]);
      }
    }
    return out;
  });
}

/** Screen 1 of design.pen as color runs. */
const SCREEN_1 = [
  [
    ["export async function ", "keyword"],
    ["resumeSession", "function"],
    ["(id: ", "plain"],
    ["string", "keyword"],
    [") {", "plain"],
  ],
  [
    ["  ", "plain"],
    ["const ", "keyword"],
    ["snap = ", "plain"],
    ["await ", "keyword"],
    ["store.latestSnapshot(id);", "plain"],
  ],
  [
    ["  ", "plain"],
    ["return ", "keyword"],
    ["runtime.attach(snap, { replay: ", "plain"],
    ['"tail" ', "string"],
    ["});", "plain"],
  ],
  [["}", "plain"]],
];

describe("highlight", () => {
  it("colors the screen 1 code block like design.pen", () => {
    expect(runs(RESUME, "ts")).toEqual(SCREEN_1);
  });

  it("colors the same on a slow machine without a time limit; the renderer's limit cuts the line (POLISH-154)", () => {
    // The tokenizer reads the clock between matches; each read jumps a second ahead, as if every match stalled.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    try {
      expect(runs(RESUME, "ts")).toEqual(SCREEN_1);
      const cut = highlight(RESUME, "ts")[0];
      expect(cut.map((t) => t.content).join("")).toBe(RESUME.split("\n")[0]);
      expect(cut.length).toBeLessThan(5);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps every character, also for unknown languages", () => {
    for (const lang of ["ts", "brainfuck", ""]) {
      const lines = highlight(RESUME, lang);
      expect(
        lines.map((l) => l.map((t) => t.content).join("")).join("\n"),
      ).toBe(RESUME);
    }
  });

  it("resolves aliases and rejects unknown languages", () => {
    expect(resolveLanguage("TS")).toBe("ts");
    expect(resolveLanguage("sh")).toBe("sh");
    expect(resolveLanguage("py")).toBe("py");
    expect(resolveLanguage("nope")).toBeNull();
    expect(resolveLanguage(undefined)).toBeNull();
  });
});

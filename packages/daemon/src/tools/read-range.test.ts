import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRawText } from "./read.ts";
// MCP-054: ranges of the raw read found by a scan give the same text as the line split they replaced.
test("a range is the lines of the old split, for every edge", async () => {
  const d = await mkdtemp(join(tmpdir(), "rr-"));
  const cases = ["", "a", "a\n", "a\nb", "a\r\nb\r\n", "a\n\nb\n\n", "\n\n"];
  for (const c of cases) {
    await writeFile(join(d, "f"), c);
    const lines = c.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (let off = 1; off <= lines.length + 1; off++) for (const lim of [undefined, 0, 1, 2, 5]) {
      const total = lines.length;
      let want: string | Error;
      if (off > total && !(off === 1 && total === 0)) want = new Error("past");
      else { const end = lim === undefined ? total : Math.min(total, off - 1 + lim); want = lines.slice(off - 1, end).join(""); }
      const got = await readRawText(d, "f", { offset: off, limit: lim }).catch(() => new Error("past"));
      expect([c, off, lim, got instanceof Error ? "ERR" : got]).toEqual([c, off, lim, want instanceof Error ? "ERR" : want]);
    }
  }
});

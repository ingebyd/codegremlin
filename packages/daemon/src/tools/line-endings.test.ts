// Edits in files with CRLF, both kinds of line ends and a BOM (WIN-246).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit, createEditTool } from "./edit.ts";

const edited = (content: string, old: string, next: string) => applyEdit(content, old, next).content;

describe("line endings", () => {
  test("a CRLF file matches text with LF and stays CRLF", () => {
    expect(edited("a\r\nb\r\nc\r\n", "a\nb\n", "a\nx\ny\n")).toBe("a\r\nx\r\ny\r\nc\r\n");
    expect(edited("a\r\nb\r\n", "a\r\nb", "a\r\nz")).toBe("a\r\nz\r\n");
    expect(edited("a\r\nb\r\nc", "b\n", "")).toBe("a\r\nc");
    expect(edited("a\r\nb", "\nb", "\nb\nc")).toBe("a\r\nb\r\nc");
  });

  test("in a mixed file only the changed lines are written", () => {
    expect(edited("a\r\nb\nc\r\nd\n", "a\nb\nc\nd", "a\nB\nc\nd")).toBe("a\r\nB\nc\r\nd\n");
    expect(edited("a\nb\r\nc\n", "b\nc", "b\nnew\nc")).toBe("a\nb\r\nnew\nc\n");
    expect(edited("one\r\ntwo\nthree\r\n", "two", "TWO")).toBe("one\r\nTWO\nthree\r\n");
  });

  test("lines between two changes keep their own ends", () => {
    expect(edited("a\r\nb\nc\r\nd\n", "a\nb\nc", "A\nb\nC")).toBe("A\r\nb\nC\r\nd\n");
    expect(edited("a\r\nb\nc\r\nd\n", "a\nb\nc\nd\n", "x\na\nb\nd\ny\n")).toBe("x\r\na\r\nb\nd\ny\n");
  });

  test("a line kept while the next one goes keeps its own end", () => {
    expect(edited("a\r\nb\nc\r\n", "a\nb", "a")).toBe("a\r\nc\r\n");
    expect(edited("a\nb\r\nc\n", "a\nb", "a")).toBe("a\nc\n");
    expect(edited("a\r\nb\nc\r\n", "a\nb\n", "a\n")).toBe("a\r\nc\r\n");
  });

  test("by whitespace too: as in a file with LF, with the file's line ends", () => {
    const args = ["if (a) {\n  b();\n}", "if (a) {\n  c();\n}"] as const;
    const lf = "if (a) {\n\tb();\n}\n";
    expect(edited(lf.replaceAll("\n", "\r\n"), ...args)).toBe(edited(lf, ...args).replaceAll("\n", "\r\n"));
  });

  test("the same text with other line ends is found twice", () => {
    expect(() => edited("a\nb\r\na\r\nb\r\n", "a\nb", "x")).toThrow();
  });

  test("only the line ends change when that is the edit", () => {
    expect(edited("a\r\nb\nc", "a\r\nb", "a\nb")).toBe("a\nb\nc");
  });

  test("the line number counts lines", () => {
    expect(applyEdit("a\r\nb\r\nc\r\n", "c", "d").line).toBe(3);
  });

  test("the tool keeps the BOM, also when the model copies it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gremlin-eol-"));
    const file = join(dir, "a.cs");
    const tool = createEditTool({ cwd: dir });
    writeFileSync(file, "\uFEFFusing A;\r\nusing B;\r\n");
    await tool.execute("1", { path: "a.cs", old: "using A;\nusing B;", new: "using A;\nusing C;" });
    expect(readFileSync(file, "utf8")).toBe("\uFEFFusing A;\r\nusing C;\r\n");
    await tool.execute("2", { path: "a.cs", old: "\uFEFFusing A;", new: "\uFEFFusing Z;" });
    expect(readFileSync(file, "utf8")).toBe("\uFEFFusing Z;\r\nusing C;\r\n");
  });
});

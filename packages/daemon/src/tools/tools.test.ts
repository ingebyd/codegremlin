import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { createTools } from "./index.ts";
import { MAX_OUTPUT_BYTES, withFileLock } from "./common.ts";
import { applyEdit } from "./edit.ts";
import { onWindows, sh } from "../testing/shell.ts";

let cwd: string;
let tools: Record<string, AgentTool<any>>;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "tools-test-"));
  tools = Object.fromEntries(createTools({ cwd }).map((t) => [t.name, t]));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function run(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult<any>> {
  return tools[name]!.execute("call-1", params, signal);
}

function text(result: AgentToolResult<any>): string {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected text content");
  return first.text;
}

/**
 * Lock holders that log entering and leaving and touch the disk in between, so a holder that ran
 * beside another one would show up as interleaved events.
 */
function lockLog() {
  const events: string[] = [];
  const hold = (path: string, name: string, until?: Promise<void>) =>
    withFileLock(path, async () => {
      events.push(`in ${name}`);
      await readFile(path).catch(() => null);
      await until;
      events.push(`out ${name}`);
    });
  /** Names in the order they held the lock; throws if two holders overlapped. */
  const holders = () => {
    const names: string[] = [];
    for (let i = 0; i < events.length; i += 2) {
      const name = events[i]!.slice(3);
      expect([events[i], events[i + 1]]).toEqual([`in ${name}`, `out ${name}`]);
      names.push(name);
    }
    return names;
  };
  return { events, hold, holders };
}

describe("createTools", () => {
  test("returns read, write, edit, bash with short descriptions", () => {
    expect(Object.keys(tools)).toEqual(["read", "write", "edit", "bash"]);
    for (const tool of Object.values(tools)) {
      expect(tool.description.length).toBeLessThan(150);
      expect(tool.label.length).toBeGreaterThan(0);
    }
  });
});

describe("read", () => {
  test("numbers lines, relative to cwd", async () => {
    await writeFile(join(cwd, "a.txt"), "one\ntwo\nthree\n");
    const result = await run("read", { path: "a.txt" });
    expect(text(result)).toBe("1\tone\n2\ttwo\n3\tthree");
    expect(result.details).toMatchObject({ startLine: 1, endLine: 3, totalLines: 3, truncated: false });
  });

  test("accepts absolute paths", async () => {
    await writeFile(join(cwd, "a.txt"), "x");
    expect(text(await run("read", { path: join(cwd, "a.txt") }))).toBe("1\tx");
  });

  test("offset and limit, padded numbers, hint to continue", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\n");
    await writeFile(join(cwd, "a.txt"), lines);
    const out = text(await run("read", { path: "a.txt", offset: 9, limit: 2 }));
    expect(out).toBe(" 9\tl9\n10\tl10\n[showing lines 9-10 of 12, continue with offset=11]");
  });

  test("truncates large files keeping the head", async () => {
    const line = "x".repeat(99);
    await writeFile(join(cwd, "big.txt"), Array(1000).fill(line).join("\n"));
    const result = await run("read", { path: "big.txt" });
    const out = text(result);
    expect(out.startsWith("  1\txxx")).toBe(true);
    expect(Buffer.byteLength(out)).toBeLessThan(MAX_OUTPUT_BYTES + 200);
    expect(result.details.truncated).toBe(true);
    expect(out).toMatch(new RegExp(`continue with offset=${result.details.endLine + 1}]$`));
  });

  test("a single huge line still shows its head", async () => {
    await writeFile(join(cwd, "one.txt"), "y".repeat(MAX_OUTPUT_BYTES * 2));
    const result = await run("read", { path: "one.txt" });
    expect(result.details.truncated).toBe(true);
    expect(text(result)).toContain("[line 1 cut at 30.0 KB]");
  });

  test("a huge first line is cut on a character boundary and marked before continuing", async () => {
    // 3-byte characters, so a raw byte cut at 30 KB would split one.
    await writeFile(join(cwd, "wide.txt"), "\u20ac".repeat(MAX_OUTPUT_BYTES) + "\nnext\n");
    const result = await run("read", { path: "wide.txt" });
    const out = text(result);
    expect(out).not.toContain("\uFFFD");
    expect(out).toContain("[line 1 cut at 30.0 KB; truncated at 30.0 KB: showing lines 1-1 of 2, continue with offset=2]");
  });

  test("a huge single-line file is read in bounded chunks", async () => {
    await writeFile(join(cwd, "huge.json"), "z".repeat(5 * 1024 * 1024) + "\nend");
    const result = await run("read", { path: "huge.json", limit: 1 });
    expect(Buffer.byteLength(text(result))).toBeLessThan(MAX_OUTPUT_BYTES + 200);
    expect(result.details).toMatchObject({ endLine: 1, totalLines: 2, truncated: true });
  });

  test("a long line cut inside a 4-byte character is still reported as cut", async () => {
    // The cut lands inside the emoji and backs off to a size that would fit the budget.
    await writeFile(join(cwd, "emoji.txt"), "a".repeat(MAX_OUTPUT_BYTES - 3) + "\u{1F600}tail");
    const result = await run("read", { path: "emoji.txt" });
    expect(result.details.truncated).toBe(true);
    expect(text(result)).toContain("[line 1 cut at 30.0 KB]");
  });

  test.skipIf(onWindows)("read and edit refuse a named pipe instead of blocking on it", async () => {
    const fifo = join(cwd, "pipe");
    expect(spawnSync("/usr/bin/mkfifo", [fifo]).status).toBe(0);
    await expect(run("read", { path: "pipe" })).rejects.toThrow("not a regular file");
    await expect(run("edit", { path: "pipe", old: "a", new: "b" })).rejects.toThrow("not a regular file");
    await expect(run("write", { path: "pipe", content: "x" })).rejects.toThrow("not a regular file");
  });

  test("CRLF files read without carriage returns", async () => {
    await writeFile(join(cwd, "crlf.txt"), "a\r\nb\r\n");
    expect(text(await run("read", { path: "crlf.txt" }))).toBe("1\ta\n2\tb");
  });

  test("empty file", async () => {
    await writeFile(join(cwd, "e.txt"), "");
    expect(text(await run("read", { path: "e.txt" }))).toBe("(empty file)");
  });

  test("errors: missing file, directory, offset past end", async () => {
    await expect(run("read", { path: "nope.txt" })).rejects.toThrow("File not found");
    await mkdir(join(cwd, "dir"));
    await expect(run("read", { path: "dir" })).rejects.toThrow("is a directory");
    await writeFile(join(cwd, "a.txt"), "a\nb\n");
    await expect(run("read", { path: "a.txt", offset: 5 })).rejects.toThrow("past the end");
  });
});

describe("tool paths and locks", () => {
  // Windows itself folds `link/..` by text.
  test.skipIf(onWindows)("relative paths follow symlinks before `..`, like the shell", async () => {
    await mkdir(join(cwd, "real", "inner"), { recursive: true });
    await symlink(join(cwd, "real", "inner"), join(cwd, "link"));
    await run("write", { path: "link/../file.txt", content: "x" });
    expect(await readFile(join(cwd, "real", "file.txt"), "utf8")).toBe("x");
    expect(await Bun.file(join(cwd, "file.txt")).exists()).toBe(false);
  });

  test("a file and a symlink to it share one lock", async () => {
    await writeFile(join(cwd, "f.txt"), "f");
    await symlink(join(cwd, "f.txt"), join(cwd, "alias.txt"));
    const log = lockLog();
    const paths = [join(cwd, "alias.txt"), join(cwd, "f.txt"), `${cwd}/./F.TXT`];
    await Promise.all(Array.from({ length: 30 }, (_, i) => log.hold(paths[i % paths.length]!, `${i}`)));
    expect(log.holders().sort()).toEqual(Array.from({ length: 30 }, (_, i) => `${i}`).sort());
  });

  test("calls with one spelling run in the order they were made", async () => {
    await writeFile(join(cwd, "f.txt"), "f");
    const log = lockLog();
    await Promise.all(Array.from({ length: 20 }, (_, i) => log.hold(join(cwd, "f.txt"), `${i}`)));
    expect(log.holders()).toEqual(Array.from({ length: 20 }, (_, i) => `${i}`));
  });
});

describe("stopped runs", () => {
  test("write and edit do nothing once the run is aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(run("write", { path: "w.txt", content: "x" }, ac.signal)).rejects.toThrow("Aborted");
    expect(await Bun.file(join(cwd, "w.txt")).exists()).toBe(false);
    await writeFile(join(cwd, "e.txt"), "old\n");
    await expect(run("edit", { path: "e.txt", old: "old", new: "new" }, ac.signal)).rejects.toThrow("Aborted");
    expect(await readFile(join(cwd, "e.txt"), "utf8")).toBe("old\n");
    await expect(run("read", { path: "e.txt" }, ac.signal)).rejects.toThrow("Aborted");
  });

  test("bash runs one command at a time, so each result is saved as it ends", () => {
    expect(tools.bash!.executionMode).toBe("sequential");
  });
});

describe("write", () => {
  test("creates parent folders and overwrites", async () => {
    const result = await run("write", { path: "deep/er/f.txt", content: "hello" });
    expect(text(result)).toBe("Wrote 5 bytes to deep/er/f.txt");
    expect(await readFile(join(cwd, "deep/er/f.txt"), "utf8")).toBe("hello");
    await run("write", { path: "deep/er/f.txt", content: "bye" });
    expect(await readFile(join(cwd, "deep/er/f.txt"), "utf8")).toBe("bye");
  });

  test("accepts absolute paths", async () => {
    await run("write", { path: join(cwd, "abs.txt"), content: "z" });
    expect(await readFile(join(cwd, "abs.txt"), "utf8")).toBe("z");
  });

  test("the lint names the tool the model has: edit, or write again without edit (DES-150)", async () => {
    const bad = '<html><body><div style="background: linear-gradient(#7c3aed, #ec4899)">x</div></body></html>';
    const write = (canEdit: boolean) => createTools({ cwd, canEdit: () => canEdit }).find((t) => t.name === "write")!;
    const withEdit = text(await write(true).execute("w1", { path: "a.html", content: bad }));
    expect(withEdit).toContain("Fix them in the same file with edit,");
    const writeOnly = text(await write(false).execute("w2", { path: "a.html", content: bad }));
    expect(writeOnly).toContain("Fix them in the same file with write (the whole file again),");
    expect(writeOnly).not.toContain("with edit");
    await writeFile(join(cwd, "b.html"), bad.replace("#7c3aed", "#123456"));
    const edited = text(await run("edit", { path: "b.html", old: "#123456", new: "#7c3aed" }));
    expect(edited).toContain("Fix them in the same file with edit,");
  });
});

describe("edit", () => {
  test("exact match", async () => {
    await writeFile(join(cwd, "f.ts"), "const a = 1;\nconst b = 2;\n");
    const result = await run("edit", { path: "f.ts", old: "const b = 2;", new: "const b = 3;" });
    expect(text(result)).toBe("Edited f.ts at line 2");
    expect(result.details.match).toBe("exact");
    expect(await readFile(join(cwd, "f.ts"), "utf8")).toBe("const a = 1;\nconst b = 3;\n");
  });

  test("replacement text with $ patterns is inserted literally", () => {
    expect(applyEdit("a\nb\n", "b", "$& $1 $$").content).toBe("a\n$& $1 $$\n");
  });

  test("fuzzy match ignores indentation and whitespace runs, fixes new indentation", async () => {
    const file = "function f() {\n    if (x) {\n        return  1;\n    }\n}\n";
    await writeFile(join(cwd, "f.ts"), file);
    // The model lost the indentation and collapsed a double space.
    const result = await run("edit", {
      path: "f.ts",
      old: "if (x) {\n    return 1;\n}",
      new: "if (x) {\n    return 2;\n}",
    });
    expect(result.details).toMatchObject({ match: "fuzzy", line: 2 });
    expect(text(result)).toContain("matched ignoring whitespace");
    expect(await readFile(join(cwd, "f.ts"), "utf8")).toBe(
      "function f() {\n    if (x) {\n        return 2;\n    }\n}\n",
    );
  });

  test("fuzzy match tolerates trailing spaces and blank edge lines in old", () => {
    const out = applyEdit("a\n  b  \n  c\nd\n", "\nb\nc\n\n", "  B\n  C\n");
    expect(out.match).toBe("fuzzy");
    expect(out.content).toBe("a\n  B\n  C\nd\n");
  });

  test("exact match in a CRLF file writes new lines with CRLF", () => {
    expect(applyEdit("a\r\nb\r\nc\r\n", "b", "x\ny").content).toBe("a\r\nx\r\ny\r\nc\r\n");
    // A file that mixes endings is left as the model wrote it.
    expect(applyEdit("a\r\nb\nc\n", "b", "x\ny").content).toBe("a\r\nx\ny\nc\n");
  });

  test("fuzzy match of the last line of a CRLF file without a final break keeps CRLF", () => {
    expect(applyEdit("a\r\n  b  b", "b b", "x\ny").content).toBe("a\r\n  x\r\n  y");
  });

  test("fuzzy match keeps CRLF line endings", () => {
    const fuzzy = applyEdit("a\r\n  b  b\r\nc\r\n", "b b", "x");
    expect(fuzzy.match).toBe("fuzzy");
    expect(fuzzy.content).toBe("a\r\n  x\r\nc\r\n");
  });

  test("fuzzy match with empty new deletes the lines", () => {
    expect(applyEdit("a\n  b  x\nc\n", "b x", "").content).toBe("a\nc\n");
  });

  test("ambiguous exact match errors with count and hint", async () => {
    await writeFile(join(cwd, "f.ts"), "x = 1;\nx = 1;\nx = 1;\n");
    const err = run("edit", { path: "f.ts", old: "x = 1;", new: "x = 2;" });
    await expect(err).rejects.toThrow("Found 3 matches");
    await expect(err).rejects.toThrow("Add surrounding lines");
    expect(await readFile(join(cwd, "f.ts"), "utf8")).toBe("x = 1;\nx = 1;\nx = 1;\n");
  });

  test("ambiguous fuzzy match errors", () => {
    expect(() => applyEdit("  a\nb\n    a\n", "a ", "z")).toThrow("Found 2 matches");
  });

  test("edit and write run sequentially so parallel edits of one file are not lost", () => {
    expect(tools.edit!.executionMode).toBe("sequential");
    expect(tools.write!.executionMode).toBe("sequential");
  });

  test("fuzzy match keeps other line endings of a mixed file", () => {
    const out = applyEdit("a\r\n  b  b\r\nc\nd\n", "b b", "x");
    expect(out.content).toBe("a\r\n  x\r\nc\nd\n");
  });

  test("blank edge lines in old are used as context first", () => {
    // Without the blank lines `b` would match twice; with them, once. No blank line is duplicated.
    const file = "x\n  b\ny\n\n  b\n\nz\n";
    const out = applyEdit(file, "\nb\n\n", "\nB\n\n");
    expect(out.match).toBe("fuzzy");
    expect(out.content).toBe("x\n  b\ny\n\n  B\n\nz\n");
  });

  test("relaxed blank edges drop the same blank lines from new", () => {
    const out = applyEdit("a\n  b\nc\n", "\nb\n", "\nB\n");
    expect(out.content).toBe("a\n  B\nc\n");
  });

  test("fuzzy deletion of the last lines of a file without a trailing newline", () => {
    expect(applyEdit("a\n  b  x", "b x", "").content).toBe("a");
  });

  test("refuses to rewrite a file that is not valid UTF-8", async () => {
    const bytes = Buffer.from([0x61, 0x62, 0x63, 0x0a, 0xe9, 0x0a]);
    await writeFile(join(cwd, "latin1.txt"), bytes);
    await expect(run("edit", { path: "latin1.txt", old: "abc", new: "xyz" })).rejects.toThrow("not valid UTF-8");
    expect(Buffer.compare(await readFile(join(cwd, "latin1.txt")), bytes)).toBe(0);
  });

  test("concurrent edits of one file from two sessions are both applied", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    await writeFile(join(cwd, "shared.txt"), lines.join("\n") + "\n");
    const other = Object.fromEntries(createTools({ cwd }).map((t) => [t.name, t]));
    await Promise.all(
      lines.map((l, i) =>
        (i % 2 === 0 ? tools : other).edit!.execute(`c${i}`, { path: "shared.txt", old: `${l}\n`, new: `edited ${i}\n` }),
      ),
    );
    const after = await readFile(join(cwd, "shared.txt"), "utf8");
    expect(after).toBe(lines.map((_, i) => `edited ${i}`).join("\n") + "\n");
  });

  test("reindent shifts dedented lines too", () => {
    const file = "def f():\n    if x:\n        y = 1\n    return y\n";
    // The model under-indented every line by four spaces.
    const out = applyEdit(file, "if x:\n    y = 1\nreturn  y", "if x:\n    y = 2\nreturn y");
    expect(out.content).toBe("def f():\n    if x:\n        y = 2\n    return y\n");
  });

  test("reindent removes extra indentation when the model over-indents", () => {
    const out = applyEdit("a:\n  b  c\nd\n", "      b c\n    d", "      B\n    D");
    expect(out.content).toBe("a:\n  B\nD\n");
  });

  test("the final line break is not a blank line for fuzzy matching", () => {
    // The EOF sentinel must not make the second copy a unique match.
    expect(() => applyEdit("  a  b\nx\n  a  b\n", "a b\n\n", "z")).toThrow("Found 2 matches");
  });

  test("fuzzy replacement keeps a requested final newline", () => {
    expect(applyEdit("x\n  a  b", "a b", "last\n").content).toBe("x\n  last\n");
  });

  test("keeps a UTF-8 BOM", async () => {
    await writeFile(join(cwd, "bom.txt"), "\uFEFFfirst\nsecond\n");
    await run("edit", { path: "bom.txt", old: "second", new: "2nd" });
    expect(await readFile(join(cwd, "bom.txt"), "utf8")).toBe("\uFEFFfirst\n2nd\n");
  });

  test("not found and invalid input", async () => {
    await writeFile(join(cwd, "f.ts"), "abc\n");
    await expect(run("edit", { path: "f.ts", old: "zzz", new: "y" })).rejects.toThrow("not found");
    await expect(run("edit", { path: "f.ts", old: "", new: "y" })).rejects.toThrow("must not be empty");
    await expect(run("edit", { path: "f.ts", old: "abc", new: "abc" })).rejects.toThrow("identical");
    await expect(run("edit", { path: "missing.ts", old: "a", new: "b" })).rejects.toThrow("File not found");
  });
});

describe("bash", () => {
  test("runs in cwd and returns output", async () => {
    const result = await run("bash", { command: `${onWindows ? "pwd -W" : "pwd"}; echo err >&2` });
    expect(text(result)).toContain(sh(await realpath(cwd)));
    expect(text(result)).toContain("err");
    expect(result.details).toMatchObject({ exitCode: 0, truncated: false });
  });

  test("empty output", async () => {
    expect(text(await run("bash", { command: "true" }))).toBe("(no output)");
  });

  test("non-zero exit throws with output and code", async () => {
    await expect(run("bash", { command: "echo boom; exit 3" })).rejects.toThrow(/boom[\s\S]*exited with code 3/);
  });

  test("truncates output keeping the tail", async () => {
    // ~100 KB of numbered lines; the last line must survive.
    const result = await run("bash", { command: "seq 1 20000" });
    const out = text(result);
    expect(out.startsWith("[output truncated: showing last 30.0 KB of")).toBe(true);
    expect(out.endsWith("20000\n")).toBe(true);
    expect(out).not.toContain("\n1\n2\n");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES + 100);
    expect(result.details.truncated).toBe(true);
  });

  test("output cap holds after decoding invalid UTF-8", async () => {
    // 40 KB of 0xff: each byte decodes to a 3-byte replacement character.
    const result = await run("bash", { command: "head -c 40960 /dev/zero | tr '\\0' '\\377'" });
    expect(result.details.truncated).toBe(true);
    expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(MAX_OUTPUT_BYTES + 100);
  });

  test("stdout and stderr chunks interleaved do not break multi-byte characters", async () => {
    // Write the first byte of "é" to stdout, a line to stderr, then the second byte.
    const result = await run("bash", { command: "printf '\\303'; sleep 0.1; echo err >&2; sleep 0.1; printf '\\251\\n'" });
    expect(text(result)).toContain("é");
    expect(text(result)).not.toContain("\uFFFD");
  });

  test("rejects a timeout above the limit", async () => {
    await expect(run("bash", { command: "true", timeout: 3_000_000 })).rejects.toThrow("timeout must be between");
  });

  test("a background job draining the pipes past the timeout is not a timeout", async () => {
    // Git Bash alone takes longer than 0.1 s to start.
    const result = await run("bash", { command: "sleep 3 & echo ok", timeout: onWindows ? 2 : 0.1 });
    expect(text(result)).toBe("ok\n");
  });

  test("abort kills children in another process group (job control)", async () => {
    const marker = join(cwd, "job-alive");
    const controller = new AbortController();
    const promise = run("bash", { command: `set -m; (sleep 1.5; touch ${sh(marker)}) & sleep 30` }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    await expect(promise).rejects.toThrow("Command aborted");
    await Bun.sleep(2000);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("timeout kills the command and its children", async () => {
    const marker = join(cwd, "child-alive");
    const started = Date.now();
    // The child would write the marker after 1.5 s unless the whole group is killed.
    const promise = run("bash", { command: `echo started; (sleep 1.5; touch ${sh(marker)}) & sleep 30`, timeout: 0.5 });
    await expect(promise).rejects.toThrow(/started[\s\S]*timed out after 0.5 s/);
    expect(Date.now() - started).toBeLessThan(5000);
    await Bun.sleep(2000);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("abort signal kills the command and its children", async () => {
    const marker = join(cwd, "child-alive");
    const controller = new AbortController();
    const promise = run("bash", { command: `(sleep 1.5; touch ${sh(marker)}) & sleep 30` }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    await expect(promise).rejects.toThrow("Command aborted");
    await Bun.sleep(2000);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("already aborted signal does not start the command", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(run("bash", { command: `touch ${join(cwd, "ran")}` }, controller.signal)).rejects.toThrow("aborted");
    expect(await Bun.file(join(cwd, "ran")).exists()).toBe(false);
  });

  test("a background process does not block the result", async () => {
    const started = Date.now();
    const result = await run("bash", { command: "sleep 3 & echo done" });
    expect(text(result)).toBe("done\n");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

async function realpath(p: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(p);
}

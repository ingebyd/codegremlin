// CLI-237: `gremlin help agents` prints the compact guide for other agents; `help` alone prints the usage.
import { describe, expect, test } from "bun:test";
import { AGENTS_GUIDE, forSystem } from "./cli-agents-guide.ts";
import { EXIT, MachineReport } from "./cli-machine.ts";
import { main, parseCli } from "./cli.ts";
import { parseReviewArgs } from "./cli-review.ts";

async function run(argv: string[]) {
  let out = "";
  let err = "";
  // No daemon may be started or reached: help never connects.
  const ensure = () => Promise.reject(new Error("help must not start a daemon"));
  const code = await main(argv, { baseDir: "/", env: {}, out: (s) => void (out += s), err: (s) => void (err += s), ensure });
  return { code, out, err };
}

describe("CLI-237: gremlin help agents", () => {
  test("prints the guide on stdout with exit 0, without a daemon", async () => {
    const { code, out, err } = await run(["help", "agents"]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).toBe(`${AGENTS_GUIDE}\n`);
  });

  test("the guide covers commands, flags, exit codes, JSON shapes and examples", () => {
    for (const part of ["Commands", "Exit codes", "Result object", "Stream events", "Review answer", "Examples", "Environment"]) {
      expect(AGENTS_GUIDE).toContain(`\n${part}`);
    }
    for (const flag of ["--cwd", "--session", "--resume", "--list", "--json", "--json-stream", "--timeout", "--mode", "--role", "--model", "--answer", "--in-place", "--wait-tasks"]) {
      expect(AGENTS_GUIDE).toContain(flag);
    }
    for (const code of ["0 the turn ended done", "1 agent error", "2 bad arguments", "3 a request was denied", "4 timeout", "5 daemon not reachable", "130 interrupted"]) {
      expect(AGENTS_GUIDE).toContain(code);
    }
    for (const field of ['"sessionId"', '"outcome"', '"exitCode"', '"text"', '"changedFiles"', '"chips"', '"usage"', '"denials"', '"errors"', '"lengthCut"', '"findings"', '"severity"', '"binary"', "agentReason", "dangerous"]) {
      expect(AGENTS_GUIDE).toContain(field);
    }
    // `review` is there (CLI-236): no longer marked as coming.
    expect(AGENTS_GUIDE).not.toContain("COMING");
    expect(AGENTS_GUIDE).toMatch(/\n  gremlin review \[<commit>\|<a>\.\.<b>\] /);
    expect(AGENTS_GUIDE.split("\n").filter((l) => l.trim().startsWith("gremlin --")).length).toBeGreaterThanOrEqual(5);
  });

  test("compact and plain: at most 100 columns, ASCII only, no em dash", () => {
    for (const line of AGENTS_GUIDE.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
    expect(AGENTS_GUIDE).toMatch(/^[\x20-\x7e\n]*$/);
    expect(AGENTS_GUIDE.split("\n").length).toBeLessThan(100);
  });

  test("`help` alone prints the usage, which names `help agents`; another topic is exit 2", async () => {
    const plain = await run(["help"]);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("Usage:");
    expect(plain.out).toContain("help agents");
    const flag = await run(["--help"]);
    expect(flag.out).toBe(plain.out);
    const other = await run(["help", "\u001b[2Jno\npe"]);
    expect(other.code).toBe(2);
    expect(other.out).toBe("");
    expect(other.err).toContain("try: gremlin help agents");
    expect(other.err).toMatch(/^gremlin: [^\n]+\nHelp: gremlin --help\n$/);
    expect(other.err).not.toContain("\u001b");
  });
});

describe("CLI-237: a leading `help` with options stays a word of the command", () => {
  test("`help --session <id>` sends the text help to the session, as before", () => {
    expect(parseCli(["help", "--session", "s1"], "/").command).toEqual({ kind: "prompt", session: "s1", text: "help" });
  });

  test("main hands `help` with options to parseCli, not to the help topics", async () => {
    const { code, out, err } = await run(["help", "--list"]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("--list takes no text");
    expect(err).not.toContain("no help on");
  });
});

describe("CLI-237: the guide matches the machine mode of CLI-235 (cli-machine.ts)", () => {
  /** From a heading to the next blank line (or the next heading at the left edge). */
  const section = (title: string) => {
    const at = AGENTS_GUIDE.indexOf(`\n${title}`);
    if (at < 0) return "";
    const rest = AGENTS_GUIDE.slice(at + 1);
    const end = rest.search(/\n(\n|[A-Z])/);
    return end < 0 ? rest : rest.slice(0, end);
  };

  test("every field of the result object is named", () => {
    const result = new MachineReport("json", () => {}).result(EXIT.done);
    const keys = Object.keys(result).filter((k) => k !== "type");
    expect(keys.length).toBeGreaterThan(5);
    for (const key of keys) expect(section("Result object")).toContain("\"" + key + "\"");
  });

  test("every exit code with its outcome", () => {
    const codes = section("Exit codes");
    const results = section("Result object");
    for (const code of Object.values(EXIT)) {
      expect(codes).toMatch(new RegExp("\\n  " + code + " "));
      const { outcome } = new MachineReport("json", () => {}).result(code);
      expect(results).toContain("\"" + outcome + "\"");
    }
  });

  test("--mode, --role, --model, --connection, --in-place only with --cwd; --timeout also in human mode", () => {
    const fresh = section("Options of a new session");
    expect(fresh).toContain("(a task or --cwd;");
    for (const flag of ["--mode", "--role", "--model", "--connection", "--in-place"]) expect(fresh).toContain(flag);
    expect(section("Options of a run")).toMatch(/--timeout <s> .*also without --json/);
    expect(section("Exit codes")).toContain("--timeout exits 4 in human mode too");
  });

  test("the flags the guide teaches are accepted where it says", () => {
    expect(parseCli(["--cwd", "/p", "--json", "--timeout", "60", "--mode", "auto", "--role", "reviewer", "--model", "m", "t"], "/").command).toMatchObject({ kind: "create", machine: "json", timeoutSec: 60, permissionMode: "auto", role: "reviewer", model: "m" });
    expect(parseCli(["--session", "s", "--json-stream", "t"], "/").command).toMatchObject({ kind: "prompt", machine: "stream" });
    expect(parseCli(["--resume", "s", "--timeout", "5"], "/").command).toMatchObject({ kind: "resume", timeoutSec: 5 });
    for (const flag of [["--role", "reviewer"], ["--model", "m"], ["--mode", "ask"]]) {
      expect(() => parseCli(["--session", "s", ...flag, "t"], "/")).toThrow("only with --cwd");
    }
  });
});

describe("CLI-236: the guide matches gremlin review (cli-review.ts)", () => {
  const review = () => {
    const at = AGENTS_GUIDE.indexOf("\nReview answer");
    const rest = AGENTS_GUIDE.slice(at + 1);
    return rest.slice(0, rest.search(/\n\n/));
  };

  test("every field of the answer and of the failure is named", () => {
    for (const key of ["target", "model", "findings", "severity", "file", "line", "summary", "scenario", "fix", "sessionId", "outcome", "exitCode", "errors", "raw"]) {
      expect(review()).toContain(`"${key}"`);
    }
    for (const severity of ["high", "medium", "low"]) expect(review()).toContain(`"${severity}"`);
  });

  test("the review flags it teaches are accepted, --mode only ask", () => {
    expect(parseReviewArgs(["main..feature", "--cwd", "/p", "--model", "m", "--connection", "c", "--timeout", "900"], "/").command).toMatchObject({ target: "main..feature", model: "m", connectionId: "c", timeoutSec: 900 });
    expect(parseReviewArgs(["--mode", "ask"], "/").command).toMatchObject({ kind: "review" });
    expect(() => parseReviewArgs(["--mode", "auto"], "/")).toThrow("read-only");
    expect(AGENTS_GUIDE).toContain("--mode only ask");
  });

  test("REL-240: the guide says code goes to a cloud provider only with --connection, and names the exit code", () => {
    expect(AGENTS_GUIDE).toContain("cloud only with --connection <id>");
    expect(review()).toContain("cloud_needs_connection");
    expect(review()).toContain("--timeout: one deadline, git too");
  });

  test("CLI-238: --base is taught and accepted only with the default target", () => {
    expect(AGENTS_GUIDE).toMatch(/\n  gremlin review --base <ref> /);
    expect(AGENTS_GUIDE).toContain("--base with a commit or range");
    expect(parseReviewArgs(["--base", "feat/canvas", "--timeout", "900"], "/").command).toMatchObject({ base: "feat/canvas", timeoutSec: 900 });
    expect(() => parseReviewArgs(["main..feature", "--base", "main"], "/")).toThrow("--base");
  });
});

test("on Windows the texts do not call the computer a Mac (WIN-249)", () => {
  expect(forSystem(AGENTS_GUIDE, true)).not.toMatch(/\bMac\b|macOS/);
  expect(forSystem("outside this\n  Mac without", true)).toBe("outside this\n  computer without");
  expect(forSystem(AGENTS_GUIDE, false)).toBe(AGENTS_GUIDE);
});

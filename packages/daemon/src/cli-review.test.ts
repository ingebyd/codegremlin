// `gremlin review` (CLI-236): target resolution, read-only reviewer session, the prompt, JSON validation and the one
// repair turn, exit codes and the timeout. A real daemon server with a fake streamFn and real git repositories in a
// temporary folder, never a real LLM.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDefault, main } from "./cli.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { FileList, MAX_DIFF_CHARS, MAX_FILES_CHARS, parseReviewArgs, parseReviewReply, resolveReviewTarget, reviewPrompt, ReviewTargetError, ReviewTimeoutError, runReview } from "./cli-review.ts";
import { gitEach, gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

const commit = (dir: string, message: string) => gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message]);
const sha = async (dir: string, ref: string) => (await gitOk(dir, ["rev-parse", ref])).trim();

/**
 * A repository: `main` with a.txt, branch `feat` with one commit (b.txt) over it, then uncommitted work: a.txt edited,
 * new.txt not tracked.
 */
async function makeRepo(dir: string): Promise<{ base: string; feat: string }> {
  await gitOk(dir, ["init", "-q", "-b", "main"]);
  await writeFile(join(dir, "a.txt"), "one\n");
  await gitOk(dir, ["add", "-A"]);
  await commit(dir, "initial");
  const base = await sha(dir, "HEAD");
  await gitOk(dir, ["checkout", "-q", "-b", "feat"]);
  await writeFile(join(dir, "b.txt"), "branch work\n");
  await gitOk(dir, ["add", "-A"]);
  await commit(dir, "add b");
  const feat = await sha(dir, "HEAD");
  await writeFile(join(dir, "a.txt"), "one\nuncommitted edit\n");
  await writeFile(join(dir, "new.txt"), "brand new file\n");
  return { base, feat };
}

const VALID = {
  findings: [{ severity: "high", file: "b.txt", line: 1, summary: "Wrong text.", scenario: "Any reader sees it.", fix: "Change it." }],
  summary: "Not ready: one finding.",
};

describe("parseReviewArgs", () => {
  test("a target, --cwd (default the current folder), --model, --connection, --timeout; --mode only ask", () => {
    expect(parseReviewArgs([], "/work").command).toEqual({ kind: "review", cwd: "/work/." });
    expect(parseReviewArgs(["abc..def", "--cwd", "repo", "--model", "m", "--connection", "c", "--timeout", "30", "--mode", "ask", "--json"], "/w").command).toEqual({
      kind: "review",
      cwd: "/w/repo",
      target: "abc..def",
      model: "m",
      connectionId: "c",
      timeoutSec: 30,
    });
    for (const mode of ["auto", "bypass", "plan"]) expect(() => parseReviewArgs(["--mode", mode], "/")).toThrow("review is read-only: --mode can only be ask");
    expect(() => parseReviewArgs(["a", "b"], "/")).toThrow("review takes one commit or range");
    expect(() => parseReviewArgs(["--timeout", "0"], "/")).toThrow("--timeout needs a number");
    expect(() => parseReviewArgs(["--cwd", ""], "/")).toThrow("--cwd needs a folder");
    // Flags of a session run are not review flags.
    for (const flag of [["--role", "coder"], ["--session", "s"], ["--in-place"], ["--json-stream"], ["--answer", "once"]]) expect(() => parseReviewArgs(flag, "/")).toThrow();
  });
});

describe("parseReviewReply", () => {
  test("takes the JSON object, also in a code fence or with words around it", () => {
    const text = JSON.stringify(VALID);
    for (const reply of [text, `\`\`\`json\n${text}\n\`\`\``, `Here is the review:\n${text}\nThanks.`]) {
      expect(parseReviewReply(reply)).toEqual({ ok: true, findings: VALID.findings as never, summary: VALID.summary });
    }
  });

  test("severity in capitals and a line as digits are taken; unknown fields and an empty fix are dropped", () => {
    const r = parseReviewReply(JSON.stringify({ findings: [{ severity: "Medium", file: " x.ts ", line: "12", summary: "s", scenario: "c", fix: " ", extra: 1 }], summary: "", verdict: "x" }));
    expect(r).toEqual({ ok: true, findings: [{ severity: "medium", file: "x.ts", line: 12, summary: "s", scenario: "c" }], summary: "" });
    expect(parseReviewReply('{"findings": [], "summary": "Nothing found."}')).toEqual({ ok: true, findings: [], summary: "Nothing found." });
  });

  test("names what is wrong, for the repair turn", () => {
    const bad = (value: unknown) => parseReviewReply(typeof value === "string" ? value : JSON.stringify(value));
    expect(bad("## Summary\nP0: 0")).toEqual({ ok: false, problem: "no JSON object in the answer" });
    expect(bad([])).toMatchObject({ ok: false, problem: "the answer must be one JSON object" });
    expect(bad({ summary: "s" })).toMatchObject({ problem: '"findings" must be an array' });
    expect(bad({ findings: [] })).toMatchObject({ problem: '"summary" must be a string' });
    const f = VALID.findings[0]!;
    expect(bad({ findings: [{ ...f, severity: "P1" }], summary: "" })).toMatchObject({ problem: 'findings[0]."severity" must be "high", "medium" or "low"' });
    expect(bad({ findings: [{ ...f, line: 0 }], summary: "" })).toMatchObject({ problem: 'findings[0]."line" must be a line number (an integer from 1)' });
    expect(bad({ findings: [{ ...f, line: "12-14" }], summary: "" })).toMatchObject({ problem: expect.stringContaining('"line"') });
    expect(bad({ findings: [{ ...f, scenario: "" }], summary: "" })).toMatchObject({ problem: 'findings[0]."scenario" must be a non-empty string' });
    expect(bad({ findings: [{ ...f, file: 3 }], summary: "" })).toMatchObject({ problem: 'findings[0]."file" must be a non-empty string' });
    expect(bad({ findings: [{ ...f, fix: 5 }], summary: "" })).toMatchObject({ problem: 'findings[0]."fix" must be a string when given' });
  });
});

describe("resolveReviewTarget", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-review-target-")));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a commit: its own diff against its parent, named by its full id and subject", async () => {
    const { feat } = await makeRepo(dir);
    const t = await resolveReviewTarget(dir, "HEAD");
    expect(t).toMatchObject({ top: dir, kind: "commit", label: `commit ${feat} "add b"`, files: "A\tb.txt\n", truncated: false, gitCommand: `git show ${feat}` });
    expect(t.diff).toContain("+branch work");
    // Not the uncommitted work.
    expect(t.diff).not.toContain("uncommitted edit");
    // A root commit is reviewed against the empty tree.
    const root = await resolveReviewTarget(dir, "main");
    expect(root.files).toBe("A\ta.txt\n");
  });

  test("a range a..b and a...b (from the merge base); an empty side is HEAD", async () => {
    const { base, feat } = await makeRepo(dir);
    const two = await resolveReviewTarget(dir, "main..feat");
    expect(two).toMatchObject({ kind: "range", label: `range ${base}..${feat}`, files: "A\tb.txt\n" });
    expect((await resolveReviewTarget(dir, "main..")).label).toBe(`range ${base}..${feat}`);
    // main moves on: `...` still reviews only the branch's own work.
    await gitOk(dir, ["stash", "push", "-u", "-q", "-m", "review-test"]);
    await gitOk(dir, ["checkout", "-q", "main"]);
    await writeFile(join(dir, "c.txt"), "main work\n");
    await gitOk(dir, ["add", "-A"]);
    await commit(dir, "main moves");
    const three = await resolveReviewTarget(dir, "main...feat");
    expect(three.files).toBe("A\tb.txt\n");
    expect((await resolveReviewTarget(dir, "main..feat")).files).toBe("A\tb.txt\nD\tc.txt\n");
  });

  test("by default the branch over main plus uncommitted work, new files included; from a subfolder too", async () => {
    const { base } = await makeRepo(dir);
    await mkdir(join(dir, "sub"));
    const t = await resolveReviewTarget(join(dir, "sub"));
    expect(t).toMatchObject({ top: dir, kind: "branch", label: `branch feat over main (merge base ${base}) plus uncommitted work` });
    expect(t.files).toBe("M\ta.txt\nA\tb.txt\nA\tnew.txt (new, not committed)\n");
    for (const part of ["+uncommitted edit", "+branch work", "+brand new file"]) expect(t.diff).toContain(part);
    // On main itself: only the uncommitted work.
    await gitOk(dir, ["stash", "push", "-q", "-m", "review-test"]);
    await gitOk(dir, ["checkout", "-q", "main"]);
    await writeFile(join(dir, "a.txt"), "one\nedit on main\n");
    const onMain = await resolveReviewTarget(dir);
    expect(onMain.label).toBe("uncommitted work on branch main");
    expect(onMain.files).toBe("M\ta.txt\nA\tnew.txt (new, not committed)\n");
  });

  test("master when there is no main; no main branch at all: only the uncommitted work", async () => {
    await makeRepo(dir);
    await gitOk(dir, ["branch", "-m", "main", "master"]);
    expect((await resolveReviewTarget(dir)).label).toContain("branch feat over master");
    await gitOk(dir, ["branch", "-m", "master", "trunk"]);
    const t = await resolveReviewTarget(dir);
    expect(t.label).toBe("uncommitted work on branch feat (no main or master branch to compare with)");
    expect(t.files).toBe("M\ta.txt\nA\tnew.txt (new, not committed)\n");
  });

  test("a bad ref, a folder outside git, no commits, nothing to review: errors with their codes", async () => {
    const outside = join(dir, "plain");
    await mkdir(outside);
    // Outside any repository: the temp folder has none above it.
    await expect(resolveReviewTarget(outside)).rejects.toMatchObject({ code: "not_git_repo" });
    const repo = join(dir, "repo");
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    await expect(resolveReviewTarget(repo)).rejects.toMatchObject({ code: "no_commits" });
    await makeRepoIn(repo);
    for (const ref of ["nope", "nope..HEAD", "HEAD...nope", "--output=x"]) await expect(resolveReviewTarget(repo, ref)).rejects.toMatchObject({ code: "bad_ref" });
    expect(existsSync(join(repo, "x"))).toBe(false);
    await expect(resolveReviewTarget(repo, "HEAD..HEAD")).rejects.toMatchObject({ code: "nothing_to_review" });
    // On main with a clean work tree: nothing.
    const err = await resolveReviewTarget(repo).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewTargetError);
    expect(err).toMatchObject({ code: "nothing_to_review", params: { target: "uncommitted work on branch main" } });
  });

  test("a diff past the limit is cut and the prompt says so", async () => {
    await makeRepo(dir);
    await writeFile(join(dir, "big.txt"), `${"x".repeat(100)}\n`.repeat(MAX_DIFF_CHARS / 50));
    const t = await resolveReviewTarget(dir);
    expect(t.truncated).toBe(true);
    expect(t.diff.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
    expect(t.files).toContain("big.txt (new, not committed)");
    expect(reviewPrompt(t)).toContain(`The diff below is cut at ${MAX_DIFF_CHARS} characters`);
  });
});

async function makeRepoIn(dir: string): Promise<void> {
  await writeFile(join(dir, "a.txt"), "one\n");
  await gitOk(dir, ["add", "-A"]);
  await commit(dir, "initial");
}

describe("gremlin review against the daemon", () => {
  let dir: string;
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;
  let output: string;
  let errors: string;
  const io = { out: (s: string) => void (output += s), err: (s: string) => void (errors += s) };
  const review = (argv: string[]) => main(["review", ...argv, "--url", server.url], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, ...io });
  /** stdout: exactly one JSON object on one line. */
  const answer = (): Record<string, unknown> => {
    const lines = output.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  /** The text of the n-th user message the model got. */
  const userText = (call: number, n = 0): string => {
    const users = llm.calls[call]!.messages.filter((m) => m.role === "user");
    const content = users[n]!.content;
    return typeof content === "string" ? content : content.map((c) => ("text" in c ? c.text : "")).join("");
  };

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-cli-review-")));
    llm = createFakeLlm();
    manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: createTools, worktreesDir: join(dir, ".worktrees") });
    server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }, { id: "other-model", contextWindow: 65_536 }] }),
      llmUrl: "http://127.0.0.1:9/v1",
      token: TEST_TOKEN,
    });
    output = "";
    errors = "";
  });
  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await rm(dir, { recursive: true, force: true });
  });

  test("exit 0: a reviewer session in place, mode ask; the prompt names the target; the answer on stdout", async () => {
    const { feat } = await makeRepo(dir);
    llm.reply({ text: [JSON.stringify(VALID)] });
    expect(await review(["HEAD", "--model", "other-model"])).toBe(0);
    const s = manager.list()[0]!;
    expect(s).toMatchObject({ role: "reviewer", permissionMode: "ask", origin: "cli", cwd: dir, model: { modelId: "other-model" } });
    // In place: no worktree, no branch.
    expect(existsSync(join(dir, ".worktrees"))).toBe(false);
    expect(answer()).toEqual({ target: `commit ${feat} "add b"`, model: "other-model", findings: VALID.findings, summary: VALID.summary, sessionId: s.id });
    const prompt = userText(0);
    expect(prompt.startsWith(`Code review: commit ${feat} "add b"`)).toBe(true);
    expect(prompt).toContain(`git show ${feat}`);
    expect(prompt).toContain("+branch work");
    expect(prompt).toContain('"severity": "high" | "medium" | "low"');
    expect(llm.calls).toHaveLength(1);
  });

  test("by default the branch plus uncommitted work; no findings is still exit 0", async () => {
    const { base } = await makeRepo(dir);
    llm.reply({ text: ['{"findings": [], "summary": "Ready."}'] });
    expect(await review([])).toBe(0);
    expect(answer()).toMatchObject({ target: `branch feat over main (merge base ${base}) plus uncommitted work`, model: "fake-model", findings: [], summary: "Ready." });
    expect(userText(0)).toContain("+brand new file");
  });

  test("CLI-238: --base <ref> reviews the branch over that base; with a commit or range it is exit 2 before anything starts", async () => {
    const { canvas } = await makeChipRepo(dir);
    llm.reply({ text: ['{"findings": [], "summary": "Ready."}'] });
    expect(await review(["--base", "feat/canvas"])).toBe(0);
    expect(answer()).toMatchObject({ target: `branch chip over feat/canvas (merge base ${canvas}) plus uncommitted work`, findings: [], summary: "Ready." });
    for (const part of ["+chip work", "+chip edit", "+chip new file"]) expect(userText(0)).toContain(part);
    expect(userText(0)).not.toContain("+canvas work");
    const calls = llm.calls.length;
    const sessions = manager.list().length;
    for (const target of ["HEAD", "main..chip", "main...chip"]) {
      output = "";
      expect(await review([target, "--base", "feat/canvas"])).toBe(2);
      expect(answer()).toMatchObject({ target: null, outcome: "bad_arguments", exitCode: 2, errors: [{ code: "bad_arguments", detail: "--base sets the base of the default target: it cannot go with a commit or a range" }] });
    }
    output = "";
    expect(await review(["--base", "nope"])).toBe(2);
    expect(answer()).toMatchObject({ exitCode: 2, errors: [{ code: "bad_ref", params: { ref: "nope" } }] });
    expect(llm.calls).toHaveLength(calls);
    expect(manager.list()).toHaveLength(sessions);
  });

  test("read-only: commands and edits are denied, nothing changes, the review still finishes", async () => {
    await makeRepo(dir);
    llm.reply(
      { toolCalls: [{ name: "bash", args: { command: "git diff HEAD" } }] },
      { toolCalls: [{ name: "write", args: { path: "b.txt", content: "fixed\n" } }] },
      { toolCalls: [{ name: "read", args: { path: "b.txt" } }] },
      { text: [JSON.stringify(VALID)] },
    );
    expect(await review(["HEAD"])).toBe(0);
    expect(answer()).toMatchObject({ findings: VALID.findings });
    expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("branch work\n");
    // REL-241: the review has no `bash` and no `write` at all (review-tools.ts): each call is refused before any
    // permission request, so nothing asks and nothing runs.
    expect(errors).not.toContain("denied permission");
    const refused = llm.calls[2]!.messages.filter((m) => m.role === "toolResult");
    expect(refused.map((m) => (m as { isError?: boolean }).isError)).toEqual([true, true]);
    // The read ran.
    const results = llm.calls[3]!.messages.filter((m) => m.role === "toolResult");
    expect(JSON.stringify(results.at(-1))).toContain("branch work");
  });

  test("--mode auto or bypass is refused with exit 2 before anything starts", async () => {
    await makeRepo(dir);
    for (const mode of ["auto", "bypass"]) {
      output = "";
      expect(await review(["--mode", mode])).toBe(2);
      expect(answer()).toEqual({ target: null, model: null, sessionId: null, outcome: "bad_arguments", exitCode: 2, errors: [{ code: "bad_arguments", detail: "review is read-only: --mode can only be ask" }] });
    }
    expect(manager.list()).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  test("a bad ref or a folder outside git is exit 2, without a daemon", async () => {
    const ensure = () => Promise.reject(new Error("must not start a daemon"));
    const plain = join(dir, "plain");
    await mkdir(plain);
    expect(await main(["review", "--cwd", "plain"], { baseDir: dir, env: {}, ensure, ...io })).toBe(2);
    expect(answer()).toMatchObject({ target: null, outcome: "bad_arguments", exitCode: 2, errors: [{ code: "not_git_repo" }] });
    const repo = join(dir, "repo");
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    await makeRepoIn(repo);
    output = "";
    errors = "";
    expect(await main(["review", "nope\x1b[2J", "--cwd", repo], { baseDir: dir, env: {}, ensure, ...io })).toBe(2);
    expect(answer()).toMatchObject({ target: "nope\x1b[2J", exitCode: 2, errors: [{ code: "bad_ref", params: { ref: "nope\x1b[2J" } }] });
    expect(errors).toContain("bad_ref");
    expect(errors).not.toContain("\x1b");
    expect(output).not.toContain("\x1b");
    output = "";
    expect(await main(["review", "--cwd", "missing"], { baseDir: dir, env: {}, ensure, ...io })).toBe(2);
    expect(answer()).toMatchObject({ errors: [{ code: "cwd_not_folder" }] });
  });

  test("an answer that is not the JSON gets one repair turn in the same session", async () => {
    await makeRepo(dir);
    llm.reply({ text: ["## Summary\nP1: 1. Verdict: not ready."] }, { text: [`\`\`\`json\n${JSON.stringify(VALID)}\n\`\`\``] });
    expect(await review(["HEAD"])).toBe(0);
    expect(answer()).toMatchObject({ findings: VALID.findings, summary: VALID.summary });
    expect(manager.list()).toHaveLength(1);
    expect(llm.calls).toHaveLength(2);
    const repair = userText(1, 1);
    expect(repair).toContain("Your answer is not the review JSON: no JSON object in the answer.");
    expect(repair).toContain("Do not review again.");
    expect(errors).toContain("asking the model once to repair it");
  });

  test("REL-240: a draft JSON in an earlier reply is never validated: the last, empty reply gets the repair turn", async () => {
    await makeRepo(dir);
    const draft = { findings: [{ ...VALID.findings[0], summary: "A draft finding." }], summary: "Draft, still reading." };
    llm.reply(
      { text: [JSON.stringify(draft)], toolCalls: [{ name: "read", args: { path: "b.txt" } }] },
      { text: [""] },
      { text: [JSON.stringify(VALID)] },
    );
    expect(await review(["HEAD"])).toBe(0);
    expect(answer()).toMatchObject({ findings: VALID.findings, summary: VALID.summary });
    expect(llm.calls).toHaveLength(3);
    expect(userText(2, 1)).toContain("Your answer is not the review JSON: no JSON object in the answer.");
  });

  test("REL-240: the review JSON in the reply that calls turn_summary, then an empty reply, is the answer", async () => {
    await makeRepo(dir);
    llm.reply({ text: [JSON.stringify(VALID)], toolCalls: [{ name: "turn_summary", args: { changed: "Reviewed the commit." } }] }, { text: [""] });
    expect(await review(["HEAD"])).toBe(0);
    expect(answer()).toMatchObject({ findings: VALID.findings, summary: VALID.summary });
    expect(llm.calls).toHaveLength(2);
  });

  test("still not the JSON after the repair: exit 1 with the raw text in the error", async () => {
    await makeRepo(dir);
    llm.reply({ text: ["no json"] }, { text: ['{"findings": [{"severity": "P1"}], "summary": ""}'] });
    expect(await review(["HEAD"])).toBe(1);
    const a = answer();
    expect(a).toMatchObject({
      outcome: "error",
      exitCode: 1,
      model: "fake-model",
      sessionId: manager.list()[0]!.id,
      errors: [{ code: "review_invalid_json", detail: 'findings[0]."severity" must be "high", "medium" or "low"', raw: '{"findings": [{"severity": "P1"}], "summary": ""}' }],
    });
    expect(a.findings).toBeUndefined();
    expect(llm.calls).toHaveLength(2);
    expect(errors).toContain("error: review_invalid_json");
  });

  test("exit 1 on an agent error", async () => {
    await makeRepo(dir);
    llm.reply({ error: "model crashed" });
    expect(await review(["HEAD"])).toBe(1);
    expect(answer()).toMatchObject({ outcome: "error", exitCode: 1, errors: [{ code: "llm_error", detail: "model crashed" }] });
  });

  test("exit 4: --timeout stops the review's turn", async () => {
    await makeRepo(dir);
    llm.reply({ text: ["never"], hang: true });
    const started = Date.now();
    expect(await review(["HEAD", "--timeout", "0.3"])).toBe(4);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(answer()).toMatchObject({ outcome: "timeout", exitCode: 4, errors: [{ code: "timeout", params: { seconds: 0.3 } }] });
    expect(manager.list()[0]!.status).toBe("stopped");
  });

  test("the timeout covers the repair turn too", async () => {
    await makeRepo(dir);
    llm.reply({ text: ["no json"] }, { text: ["never"], hang: true });
    expect(await review(["HEAD", "--timeout", "1"])).toBe(4);
    expect(answer()).toMatchObject({ outcome: "timeout", exitCode: 4 });
    expect(llm.calls).toHaveLength(2);
  });

  test("exit 5: no daemon at the address", async () => {
    await makeRepo(dir);
    expect(await main(["review", "HEAD", "--url", "ws://127.0.0.1:1"], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, ...io })).toBe(5);
    expect(answer()).toMatchObject({ target: expect.stringContaining("commit "), outcome: "daemon_unreachable", exitCode: 5 });
  });

  test("`review` elsewhere than first stays a word of a task", async () => {
    llm.reply({ text: ["ok"] });
    await makeRepoIn(dir).catch(() => {});
    expect(await main(["--cwd", ".", "--in-place", "--json", "review", "--url", server.url], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, ...io })).toBe(0);
    // A machine-mode result of an ordinary run, not a review answer.
    expect(answer()).toMatchObject({ outcome: "done", text: "ok" });
    expect(userText(0)).toBe("review");
  });
});

describe("codex round 1", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-review-r1-")));
  });
  afterEach(async () => {
    await chmod(dir, 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  test("a shallow clone's boundary commit is shallow_history, not a review of every file", async () => {
    const origin = join(dir, "origin");
    await mkdir(origin);
    await makeRepo(origin);
    await gitOk(origin, ["checkout", "-q", "main"]).catch(() => {});
    const shallow = join(dir, "shallow");
    await gitOk(dir, ["clone", "-q", "--depth", "1", "--branch", "feat", `file://${origin}`, shallow]);
    await expect(resolveReviewTarget(shallow, "HEAD")).rejects.toMatchObject({ code: "shallow_history", params: { commit: await sha(shallow, "HEAD") } });
    // A true root commit is still reviewed against the empty tree.
    expect((await resolveReviewTarget(origin, "main")).files).toBe("A\ta.txt\n");
  });

  test("a base with no common ancestor is no_merge_base, for the default target and for a...b", async () => {
    await makeRepo(dir);
    await gitOk(dir, ["stash", "push", "-u", "-q", "-m", "review-test"]);
    await gitOk(dir, ["checkout", "-q", "--orphan", "other"]);
    await writeFile(join(dir, "o.txt"), "other\n");
    await gitOk(dir, ["add", "-A"]);
    await commit(dir, "unrelated");
    await expect(resolveReviewTarget(dir)).rejects.toMatchObject({ code: "no_merge_base", params: { target: "branch other over main" } });
    await expect(resolveReviewTarget(dir, "main...other")).rejects.toMatchObject({ code: "no_merge_base" });
  });

  test("a new file git cannot read is listed as unread, not silently dropped", async () => {
    await makeRepo(dir);
    await writeFile(join(dir, "secret.txt"), "x\n");
    await chmod(join(dir, "secret.txt"), 0o000);
    try {
      const t = await resolveReviewTarget(dir);
      expect(t.unread).toEqual(["secret.txt"]);
      expect(t.diff).toContain("+brand new file");
      expect(reviewPrompt(t)).toContain("These new files could not be read for the diff: secret.txt.");
    } finally {
      await chmod(join(dir, "secret.txt"), 0o644);
    }
  });

  test("a long file list is cut with the number left out; the diff stays within its limit", async () => {
    await makeRepo(dir);
    await mkdir(join(dir, "gen"));
    for (let i = 0; i < 400; i++) await writeFile(join(dir, "gen", `${"generated-file-with-a-long-name-".repeat(2)}${i}.txt`), `${i}\n`);
    const t = await resolveReviewTarget(dir);
    expect(t.filesCut).toBe(true);
    expect(t.files.length).toBeLessThanOrEqual(MAX_FILES_CHARS + 40);
    expect(t.files).toMatch(/\.\.\. and \d+ more files\n$/);
    expect(reviewPrompt(t)).toContain("Changed files (the list is cut):");
  });

  test("a commit other than the checkout tells the model the folder is at another commit", async () => {
    const { base, feat } = await makeRepo(dir);
    const old = await resolveReviewTarget(dir, "main");
    expect(old.otherRevision).toBe(base);
    expect(reviewPrompt(old)).toContain(`The folder is checked out at another commit than ${base}`);
    // HEAD with an uncommitted edit of a tracked file: the folder is not the reviewed version either.
    const dirty = await resolveReviewTarget(dir, "HEAD");
    expect(dirty).toMatchObject({ otherRevision: feat, folder: "uncommitted_edits" });
    expect(reviewPrompt(dirty)).toContain(`The folder has uncommitted edits on top of ${feat}`);
    // Clean (a new untracked file does not count): no note.
    await gitOk(dir, ["checkout", "-q", "--", "a.txt"]);
    const current = await resolveReviewTarget(dir, "HEAD");
    expect(current.otherRevision).toBeUndefined();
    expect(reviewPrompt(current)).not.toContain("The folder");
    expect(feat).toBe(await sha(dir, "HEAD"));
  });

  test("no fsmonitor program or hook of the repository runs while the CLI reads the diff", async () => {
    await makeRepo(dir);
    const marker = join(dir, "..", `${dir.split("/").pop()}-ran`);
    const script = join(dir, ".git", "monitor.sh");
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    await gitOk(dir, ["config", "core.fsmonitor", script]);
    await mkdir(join(dir, ".git", "hooks"), { recursive: true });
    await writeFile(join(dir, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    try {
      await resolveReviewTarget(dir);
      await resolveReviewTarget(dir, "HEAD");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(marker, { force: true });
    }
  });

  test("--timeout is one deadline from the start: setup that used it up starts no turn", async () => {
    await makeRepo(dir);
    let clock = 0;
    let runs = 0;
    let out = "";
    const code = await runReview(
      { kind: "review", cwd: dir, target: "HEAD", timeoutSec: 5 },
      async () => {
        runs++;
        return { code: 0, result: null };
      },
      { out: (s) => void (out += s), err: () => {}, now: () => (clock += 6000) },
    );
    expect(code).toBe(4);
    expect(runs).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ outcome: "timeout", exitCode: 4, errors: [{ code: "timeout", params: { seconds: 5 } }] });
  });

  test("the first turn gets the time left, not the whole --timeout", async () => {
    await makeRepo(dir);
    // The start at 0, every later look at the clock (git calls too, REL-240) at 2 s.
    let calls = 0;
    const seen: (number | undefined)[] = [];
    await runReview(
      { kind: "review", cwd: dir, target: "HEAD", timeoutSec: 10 },
      async (c) => {
        seen.push(c.timeoutSec);
        return { code: 0, result: { sessionId: "s", outcome: "done", exitCode: 0, status: "done", role: "reviewer", model: { connectionId: "c", modelId: "m" }, text: JSON.stringify(VALID), changedFiles: [], chips: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, denials: [], errors: [], lengthCut: null } };
      },
      { out: () => {}, err: () => {}, now: () => (calls++ === 0 ? 0 : 2000) },
    );
    expect(seen).toEqual([8]);
  });
});

describe("codex round 2", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-review-r2-")));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("words with braces before the review object do not hide it", () => {
    const text = `The answer has the shape {findings, summary}; here it is:\n${JSON.stringify(VALID)}\nDone {ok}.`;
    expect(parseReviewReply(text)).toMatchObject({ ok: true, summary: VALID.summary });
    // An object inside a finding is not taken for the answer.
    expect(parseReviewReply(`note {"a": 1} then ${JSON.stringify(VALID)}`)).toMatchObject({ ok: true });
    expect(parseReviewReply('only {"a": 1} here')).toEqual({ ok: false, problem: '"findings" must be an array' });
  });

  test("a new file named - is read as a file, not standard input", async () => {
    await makeRepo(dir);
    await writeFile(join(dir, "-"), "dash file content\n");
    const t = await resolveReviewTarget(dir);
    expect(t.unread).toEqual([]);
    expect(t.diff).toContain("+dash file content");
  });

  test("the commit subject is read without a signature program; the real index is not rewritten", async () => {
    await makeRepo(dir);
    const marker = join(dir, "..", `${dir.split("/").pop()}-gpg`);
    const gpg = join(dir, ".git", "fake-gpg.sh");
    await writeFile(gpg, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    await gitOk(dir, ["config", "log.showSignature", "true"]);
    await gitOk(dir, ["config", "gpg.program", gpg]);
    const index = join(dir, ".git", "index");
    const before = (await Bun.file(index).arrayBuffer()).byteLength;
    const mtime = (await import("node:fs")).statSync(index).mtimeMs;
    // A stat-only change: git would refresh the index on a plain diff.
    await writeFile(join(dir, "b.txt"), "branch work\n");
    try {
      await resolveReviewTarget(dir, "HEAD");
      await resolveReviewTarget(dir);
      expect(existsSync(marker)).toBe(false);
      expect((await import("node:fs")).statSync(index).mtimeMs).toBe(mtime);
      expect((await Bun.file(index).arrayBuffer()).byteLength).toBe(before);
    } finally {
      await rm(marker, { force: true });
    }
  });

  test("starting the daemon counts against --timeout", async () => {
    await makeRepo(dir);
    let out = "";
    const slowStart = async () => {
      await new Promise((r) => setTimeout(r, 400));
      throw new Error("cannot start");
    };
    // A start that worked but took the whole time is a timeout before any turn; one that failed is still exit 5.
    const lateStart = async () => {
      await new Promise((r) => setTimeout(r, 400));
      return { info: { pid: process.pid, port: 1, token: "t", version: "x" }, started: true } as never;
    };
    expect(await main(["review", "HEAD", "--cwd", dir, "--timeout", "0.2"], { baseDir: dir, env: {}, out: (s) => void (out += s), err: () => {}, ensure: lateStart })).toBe(4);
    expect(JSON.parse(out)).toMatchObject({ outcome: "timeout", exitCode: 4, errors: [{ code: "timeout", params: { seconds: 0.2 } }] });
    out = "";
    expect(await main(["review", "HEAD", "--cwd", dir, "--timeout", "0.2"], { baseDir: dir, env: {}, out: (s) => void (out += s), err: () => {}, ensure: slowStart })).toBe(5);
  });
});

/**
 * CLI-238: main, then feat/canvas with one commit (c.txt) over it, then chip with one commit (d.txt) over feat/canvas
 * and uncommitted work: a.txt edited, e.txt not tracked.
 */
async function makeChipRepo(dir: string): Promise<{ canvas: string; chip: string }> {
  await gitOk(dir, ["init", "-q", "-b", "main"]);
  // `git stash push` in these tests makes commits too: a local identity, not the caller's git config (codex round 1).
  await gitOk(dir, ["config", "user.name", "t"]);
  await gitOk(dir, ["config", "user.email", "t@t"]);
  await writeFile(join(dir, "a.txt"), "one\n");
  await gitOk(dir, ["add", "-A"]);
  await commit(dir, "initial");
  await gitOk(dir, ["checkout", "-q", "-b", "feat/canvas"]);
  await writeFile(join(dir, "c.txt"), "canvas work\n");
  await gitOk(dir, ["add", "-A"]);
  await commit(dir, "canvas");
  const canvas = await sha(dir, "HEAD");
  await gitOk(dir, ["checkout", "-q", "-b", "chip"]);
  await writeFile(join(dir, "d.txt"), "chip work\n");
  await gitOk(dir, ["add", "-A"]);
  await commit(dir, "chip");
  const chip = await sha(dir, "HEAD");
  await writeFile(join(dir, "a.txt"), "one\nchip edit\n");
  await writeFile(join(dir, "e.txt"), "chip new file\n");
  return { canvas, chip };
}

describe("CLI-238: review --base <ref>", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-review-base-")));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("parse: --base goes only with the default target; an empty one is refused", () => {
    expect(parseReviewArgs(["--base", " feat/canvas "], "/w").command).toEqual({ kind: "review", cwd: "/w/.", base: "feat/canvas" });
    for (const target of ["HEAD", "a..b", "a...b"]) {
      expect(() => parseReviewArgs([target, "--base", "main"], "/")).toThrow("--base sets the base of the default target: it cannot go with a commit or a range");
      expect(() => parseReviewArgs(["--base", "main", target], "/")).toThrow("cannot go with a commit or a range");
    }
    expect(() => parseReviewArgs(["--base", " "], "/")).toThrow("--base needs a ref");
  });

  test("the branch over a non-main base plus uncommitted work and new files; target names the base", async () => {
    const { canvas } = await makeChipRepo(dir);
    const t = await resolveReviewTarget(dir, undefined, "feat/canvas");
    expect(t).toMatchObject({ top: dir, kind: "branch", label: `branch chip over feat/canvas (merge base ${canvas}) plus uncommitted work`, gitCommand: "git diff feat/canvas...HEAD, plus git diff HEAD and new files" });
    expect(t.files).toBe("M\ta.txt\nA\td.txt\nA\te.txt (new, not committed)\n");
    for (const part of ["+chip work", "+chip edit", "+chip new file"]) expect(t.diff).toContain(part);
    // The base's own work is not reviewed, as it would be over main.
    expect(t.diff).not.toContain("+canvas work");
    expect((await resolveReviewTarget(dir)).files).toContain("A\tc.txt\n");
    // The base moves on: still only the chip's work, from the merge base.
    await gitOk(dir, ["stash", "push", "-u", "-q", "-m", "review-test"]);
    await gitOk(dir, ["checkout", "-q", "feat/canvas"]);
    await writeFile(join(dir, "f.txt"), "later canvas work\n");
    await gitOk(dir, ["add", "-A"]);
    await commit(dir, "canvas moves");
    await gitOk(dir, ["checkout", "-q", "chip"]);
    expect((await resolveReviewTarget(dir, undefined, "feat/canvas")).files).toBe("A\td.txt\n");
  });

  test("nothing committed over the base: only the uncommitted work, and the base is still named", async () => {
    await makeChipRepo(dir);
    const t = await resolveReviewTarget(dir, undefined, "chip");
    expect(t.label).toBe("uncommitted work on branch chip over chip (nothing committed over it)");
    expect(t.files).toBe("M\ta.txt\nA\te.txt (new, not committed)\n");
  });

  test("a bad ref is bad_ref, no merge base is no_merge_base; a commit or range with a base is refused", async () => {
    await makeChipRepo(dir);
    for (const ref of ["nope", "--output=x"]) await expect(resolveReviewTarget(dir, undefined, ref)).rejects.toMatchObject({ code: "bad_ref", params: { ref } });
    expect(existsSync(join(dir, "x"))).toBe(false);
    await gitOk(dir, ["stash", "push", "-u", "-q", "-m", "review-test"]);
    await gitOk(dir, ["checkout", "-q", "--orphan", "other"]);
    await writeFile(join(dir, "o.txt"), "other\n");
    await gitOk(dir, ["add", "-A"]);
    await commit(dir, "unrelated");
    await gitOk(dir, ["checkout", "-q", "chip"]);
    await expect(resolveReviewTarget(dir, undefined, "other")).rejects.toMatchObject({ code: "no_merge_base", params: { target: "branch chip over other" } });
    await expect(resolveReviewTarget(dir, "HEAD", "main")).rejects.toThrow("a base goes only with the default target");
  });

  test("a shallow clone without the merge base is no_merge_base, exit 2 without a daemon", async () => {
    const origin = join(dir, "origin");
    await mkdir(origin);
    await makeChipRepo(origin);
    await gitOk(origin, ["stash", "push", "-u", "-q", "-m", "review-test"]);
    const shallow = join(dir, "shallow");
    await gitOk(dir, ["clone", "-q", "--depth", "1", "--no-single-branch", "--branch", "chip", `file://${origin}`, shallow]);
    await gitOk(shallow, ["branch", "-q", "canvas", "origin/feat/canvas"]);
    let output = "";
    const ensure = () => Promise.reject(new Error("must not start a daemon"));
    const code = await main(["review", "--cwd", shallow, "--base", "canvas"], { baseDir: dir, env: {}, ensure, out: (s) => void (output += s), err: () => {} });
    expect(code).toBe(2);
    expect(JSON.parse(output.trim())).toMatchObject({ exitCode: 2, errors: [{ code: "no_merge_base" }] });
  });
});

describe("REL-240", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-review-rel240-")));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("--timeout covers git working out the target: a slow git is stopped with what it started, exit 4, no turn", async () => {
    await makeRepo(dir);
    // A clean filter of the repository's config (the user's own, it runs as in their `git diff`) that hangs.
    const pidFile = join(dir, "..", `${dir.split("/").pop()}-filter.pid`);
    await writeFile(join(dir, ".gitattributes"), "*.txt filter=slow\n");
    await gitOk(dir, ["add", ".gitattributes"]);
    await commit(dir, "attributes");
    await gitOk(dir, ["config", "filter.slow.clean", `sh -c 'echo $$ > "${pidFile}"; sleep 30; cat'`]);
    await writeFile(join(dir, "a.txt"), "one\nanother uncommitted edit\n");
    let runs = 0;
    let out = "";
    const started = Date.now();
    try {
      const code = await runReview(
        { kind: "review", cwd: dir, timeoutSec: 1 },
        async () => {
          runs++;
          return { code: 0, result: null };
        },
        { out: (s) => void (out += s), err: () => {} },
      );
      expect(code).toBe(4);
      expect(runs).toBe(0);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(JSON.parse(out)).toMatchObject({ outcome: "timeout", exitCode: 4, sessionId: null, errors: [{ code: "timeout", params: { seconds: 1 } }] });
      // The filter git started went with it.
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(pid).toBeGreaterThan(0);
      for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(20);
      expect(alive(pid)).toBe(false);
    } finally {
      await rm(pidFile, { force: true });
    }
  });

  test("codex round 2: Ctrl+C while git works out the target stops git and what it started, exit 130, no turn", async () => {
    await makeRepo(dir);
    const pidFile = join(dir, "..", `${dir.split("/").pop()}-int.pid`);
    await writeFile(join(dir, ".gitattributes"), "*.txt filter=slow\n");
    await gitOk(dir, ["add", ".gitattributes"]);
    await commit(dir, "attributes");
    await gitOk(dir, ["config", "filter.slow.clean", `sh -c 'echo $$ > "${pidFile}"; sleep 30; cat'`]);
    await writeFile(join(dir, "a.txt"), "one\nanother uncommitted edit\n");
    let handler: (() => void) | undefined;
    let removed = false;
    let out = "";
    try {
      const review = runReview({ kind: "review", cwd: dir, timeoutSec: 60 }, async () => ({ code: 0, result: null }), {
        out: (s) => void (out += s),
        err: () => {},
        onInterrupt: (h) => {
          handler = h;
          return () => void (removed = true);
        },
      });
      // The filter runs: the user presses Ctrl+C.
      for (let i = 0; i < 250 && !existsSync(pidFile); i++) await Bun.sleep(20);
      expect(existsSync(pidFile)).toBe(true);
      handler!();
      expect(await review).toBe(130);
      expect(removed).toBe(true);
      expect(JSON.parse(out)).toMatchObject({ exitCode: 130, sessionId: null, errors: [{ code: "interrupted" }] });
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(20);
      expect(alive(pid)).toBe(false);
    } finally {
      await rm(pidFile, { force: true });
    }
  });

  test("a deadline already passed runs no git at all", async () => {
    await makeRepo(dir);
    await expect(resolveReviewTarget(dir, undefined, undefined, { deadline: 0, now: () => 1 })).rejects.toBeInstanceOf(ReviewTimeoutError);
  });

  test("the file list holds at most its limit while git's lines are read, and counts every file left out", () => {
    const list = new FileList();
    let most = 0;
    for (let i = 0; i < 200_000; i++) {
      list.add(`A\tsrc/generated/file-number-${i}.ts`);
      most = Math.max(most, list.held);
    }
    expect(most).toBeLessThanOrEqual(MAX_FILES_CHARS);
    const { files, cut } = list.result();
    expect(cut).toBe(true);
    const kept = files.split("\n").filter((l) => l.startsWith("A\t")).length;
    expect(files).toEndWith(`... and ${200_000 - kept} more files\n`);
    expect(list.total).toBe(200_000);
  });

  test("a real repository with thousands of new files: the list is cut with the exact number left out", async () => {
    await makeRepo(dir);
    await mkdir(join(dir, "gen"));
    const count = 3000;
    await Promise.all(Array.from({ length: count }, (_, i) => writeFile(join(dir, "gen", `file-${i}.txt`), `${i}\n`)));
    const t = await resolveReviewTarget(dir);
    expect(t.filesCut).toBe(true);
    expect(t.files.length).toBeLessThanOrEqual(MAX_FILES_CHARS + 40);
    // a.txt edited and b.txt committed over main, new.txt and the generated files new.
    const total = 2 + 1 + count;
    const kept = t.files.split("\n").filter((l) => /^[AMD]\t/.test(l)).length;
    expect(t.files).toEndWith(`... and ${total - kept} more files\n`);
    // Only the first new files are diffed, so the diff says it is cut.
    expect(t.truncated).toBe(true);
  });

  test("gitEach hands over items as git writes them and stops git when told to", async () => {
    await makeRepo(dir);
    for (let i = 0; i < 500; i++) await writeFile(join(dir, `n${i}.txt`), "x\n");
    const seen: string[] = [];
    const r = await gitEach(dir, ["ls-files", "--others", "-z"], "\0", (item) => {
      seen.push(item);
      return seen.length < 3;
    });
    expect(r.stopped).toBe(true);
    expect(seen.length).toBe(3);
    const all: string[] = [];
    const full = await gitEach(dir, ["ls-files", "--others", "-z"], "\0", (item) => void (item && all.push(item)));
    expect(full.code).toBe(0);
    expect(all.length).toBe(501);
  });
});

describe("REL-240: review goes to a cloud provider only with --connection", () => {
  let dir: string;
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;
  let output: string;
  let errors: string;
  const io = { out: (s: string) => void (output += s), err: (s: string) => void (errors += s) };
  const review = (argv: string[]) => main(["review", ...argv, "--model", "fake-model", "--url", server.url], { baseDir: dir, env: { GREMLIN_TOKEN: TEST_TOKEN }, ...io });

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agent-review-cloud-")));
    await mkdir(join(dir, "home"));
    const path = join(dir, "home", "config.json");
    // No connection named `local`: the first one, a cloud provider, is the default.
    await writeFile(
      path,
      JSON.stringify({
        connections: [
          { id: "cloud", type: "openai-compatible", url: "http://llm.test/v1", kind: "cloud", name: "Provider" },
          { id: "mac", type: "openai-compatible", url: "http://127.0.0.1:9/v1", kind: "local" },
        ],
      }),
    );
    const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://127.0.0.1:9/v1" });
    expect(registry.defaultId()).toBe("cloud");
    llm = createFakeLlm();
    manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: createTools, worktreesDir: join(dir, ".worktrees") });
    server = startServer({
      manager,
      port: 0,
      connections: registry,
      probeConnection: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }] }),
      llmUrl: "http://127.0.0.1:9/v1",
      token: TEST_TOKEN,
    });
    output = "";
    errors = "";
  });
  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await rm(dir, { recursive: true, force: true });
  });

  test("a cloud default without --connection: exit 2, cloud_needs_connection, no session, nothing sent to a model", async () => {
    await makeRepo(dir);
    llm.reply({ text: [JSON.stringify(VALID)] });
    expect(await review(["HEAD"])).toBe(2);
    expect(JSON.parse(output.trim())).toMatchObject({
      outcome: "bad_arguments",
      exitCode: 2,
      sessionId: null,
      errors: [{ code: "cloud_needs_connection", params: { connectionId: "cloud", localConnections: "mac" } }],
    });
    expect(errors).toContain('the default connection "Provider" (cloud) is a cloud provider');
    expect(errors).toContain("Pass --connection cloud");
    expect(manager.list()).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  test("--connection names the cloud one: the review runs there; a local one by name runs too", async () => {
    await makeRepo(dir);
    llm.reply({ text: [JSON.stringify(VALID)] }, { text: [JSON.stringify(VALID)] });
    expect(await review(["HEAD", "--connection", "cloud"])).toBe(0);
    expect(manager.list()[0]!.model.connectionId).toBe("cloud");
    output = "";
    expect(await review(["HEAD", "--connection", "mac"])).toBe(0);
    expect(manager.list().map((s) => s.model.connectionId).sort()).toEqual(["cloud", "mac"]);
  });

  test("localDefault: a local default is named; a daemon that names none is refused", () => {
    const info = (id: string, kind: "local" | "cloud", url = "http://127.0.0.1:9931/v1") => ({ id, kind, displayName: id, url }) as never;
    expect(localDefault({ connections: [info("local", "local")], defaultConnectionId: "local" })).toEqual({ id: "local" });
    expect(localDefault({})).toMatchObject({ refused: { params: { localConnections: "" } } });
    expect(localDefault({ connections: [info("a", "cloud")], defaultConnectionId: "a" })).toMatchObject({ refused: { params: { connectionId: "a" }, detail: expect.stringMatching(/There is no connection on this (Mac|computer)\./) } });
  });
});

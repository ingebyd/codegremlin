// The files one turn changed (CHAT-101, DESIGN-SPEC 5.5 element 05): a worktree session and one in the folder itself,
// new and deleted files, a commit made during the turn, no git, a session without a folder, restart, protocol.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { compareProtocol, supportsTurnChanges, TURN_CHANGES_PROTOCOL } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type ChatMessage, type ServerMessage, type SessionStatus, type TurnChanges } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";
import { snapshotTree, turnChanges } from "./turn-changes.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let root: string;
let repo: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-turn-changes-")));
  repo = join(root, "work");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(join(repo, "gone.txt"), "bye\n");
  await writeFile(join(repo, ".gitignore"), "*.log\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

function setup(opts: Partial<SessionManagerOptions> & { llm?: FakeLlm } = {}) {
  const llm = opts.llm ?? createFakeLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    toolsFactory: createTools,
    taskTools: false,
    questionTool: false,
    worktreesDir: join(root, "home", "worktrees"),
    maxConcurrent: 10,
    turnChanges: true,
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { llm, manager, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 2500; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

const bash = (command: string) => ({ toolCalls: [{ name: "bash", args: { command } }] });

/** The turn changes on the session's replies, in order. */
function changesOf(m: SessionManager, id: string): TurnChanges[] {
  return m
    .snapshot(id)
    .flatMap((x: ChatMessage) => (x.role === "assistant" && x.turnChanges ? [x.turnChanges] : []));
}

/** What a turn changed, as path:status:+:- lines. */
const brief = (c: TurnChanges) => c.files.map((f) => `${f.path}:${f.status}:+${f.added}:-${f.deleted}`);

describe("snapshots", () => {
  test("a snapshot leaves no branch, stash, commit or index change behind", async () => {
    await writeFile(join(repo, "a.txt"), "one\nTWO\n");
    await writeFile(join(repo, "new.txt"), "n\n");
    const status = await gitOk(repo, ["status", "--porcelain"]);
    const refs = await gitOk(repo, ["for-each-ref"]);
    const before = await snapshotTree(repo);
    expect(before).toBeTruthy();
    expect(await gitOk(repo, ["status", "--porcelain"])).toBe(status);
    expect(await gitOk(repo, ["for-each-ref"])).toBe(refs);
    expect(await gitOk(repo, ["stash", "list"])).toBe("");
    expect((await gitOk(repo, ["rev-list", "--count", "HEAD"])).trim()).toBe("1");
    await writeFile(join(repo, "new.txt"), "n\nm\n");
    const after = await snapshotTree(repo);
    expect(brief(await turnChanges(repo, before!, after!))).toEqual(["new.txt:modified:+1:-0"]);
  });

  test("a change of the same size in the second the index was written is in every snapshot, also a later one (REL-242)", async () => {
    // The same time, set by hand, for the file before and after the edit and for the index (and no look at the ctime):
    // git's stat cache cannot tell the two apart, also in a build that compares nanoseconds (codex round 1).
    await gitOk(repo, ["config", "core.trustctime", "false"]);
    const at = Math.floor(Date.now() / 1000) - 10;
    await writeFile(join(repo, "a.txt"), "1ne\ntwo\n");
    await utimes(join(repo, "a.txt"), at, at);
    await gitOk(repo, ["commit", "-q", "-a", "-m", "same second"]);
    await writeFile(join(repo, "a.txt"), "1ne\nTWO\n");
    await utimes(join(repo, "a.txt"), at, at);
    await utimes(join(repo, ".git", "index"), at, at);
    const before = await snapshotTree(repo);
    const after = await snapshotTree(repo);
    expect(await gitOk(repo, ["show", `${after}:a.txt`])).toBe("1ne\nTWO\n");
    expect(await turnChanges(repo, before!, after!)).toEqual({ files: [], added: 0, deleted: 0 });
  });

  test("a repository with an external clean filter (Git LFS) gets no snapshot: the filter never runs (PANEL-095)", async () => {
    const ran = join(repo, "..", "filter-ran");
    await gitOk(repo, ["config", "filter.lfs.clean", `sh -c 'touch ${ran}; cat'`]);
    await writeFile(join(repo, ".gitattributes"), "*.bin filter=lfs\n");
    await writeFile(join(repo, "big.bin"), "data\n");
    expect(await snapshotTree(repo)).toBeNull();
    expect(existsSync(ran)).toBe(false);
  });

  test("a repository's fsmonitor program and hooks never run for a snapshot, in any session (REL-240)", async () => {
    // A read-only review is an ordinary in-place session: its turn snapshots must run nothing the repository configures.
    const ran = join(root, "fsmonitor-ran");
    const hook = join(root, "fsmonitor.sh");
    await writeFile(hook, `#!/bin/sh\ntouch "${ran}"\nexit 1\n`, { mode: 0o755 });
    await gitOk(repo, ["config", "core.fsmonitor", hook]);
    await writeFile(join(repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
    // The test means something: git runs the program for a plain status in this repository.
    await gitOk(repo, ["status", "--porcelain"]);
    expect(existsSync(ran)).toBe(true);
    await rm(ran);
    await writeFile(join(repo, "a.txt"), "one\nTWO\n");
    await writeFile(join(repo, "new.txt"), "n\n");
    const before = await snapshotTree(repo);
    expect(before).toBeTruthy();
    await writeFile(join(repo, "new.txt"), "n\nm\n");
    const after = await snapshotTree(repo);
    expect(brief(await turnChanges(repo, before!, after!))).toEqual(["new.txt:modified:+1:-0"]);
    expect(existsSync(ran)).toBe(false);
  });

  test("a filter configured but named by no attributes file does not stop snapshots (review 2)", async () => {
    await gitOk(repo, ["config", "filter.lfs.clean", "cat"]);
    await writeFile(join(repo, "new.txt"), "n\n");
    expect(await snapshotTree(repo)).toBeTruthy();
  });
});

describe("a turn's changes", () => {
  test("a worktree session: modified, new and deleted files, a commit during the turn, no ignored ones", async () => {
    const { llm, manager, events } = setup();
    llm.reply(
      bash("printf 'one\\nTWO\\nthree\\n' > a.txt && git add -A && git commit -q -m mid"),
      bash("printf 'x\\ny\\n' > src.txt && mkdir -p d && echo z > d/n.txt && rm gone.txt && echo log > run.log"),
      { text: ["Done."] },
    );
    const s = await manager.create({ cwd: repo, prompt: "work", model: "m", permissionMode: "bypass" });
    const meta = await settled(manager, s.id);
    expect(meta.status).toBe("done");
    expect(meta.worktree).toBeTruthy();
    const [c] = changesOf(manager, s.id);
    expect(brief(c!)).toEqual(["a.txt:modified:+2:-1", "d/n.txt:added:+1:-0", "gone.txt:deleted:+0:-1", "src.txt:added:+2:-0"]);
    expect(c!.added).toBe(5);
    expect(c!.deleted).toBe(2);
    // The event comes before the session's done, for the turn's last reply.
    const ev = events.findIndex((e) => e.t === "turnChanges" && e.id === s.id);
    const done = events.findIndex((e) => e.t === "session" && e.session.id === s.id && e.session.status === "done");
    expect(ev).toBeGreaterThanOrEqual(0);
    expect(ev).toBeLessThan(done);
    const last = manager.snapshot(s.id).findLast((x) => x.role === "assistant");
    expect(last?.role === "assistant" && last.turnChanges).toEqual(c!);
    // The user's repository gets nothing: no new branch but the session's, no stash.
    expect(await gitOk(repo, ["stash", "list"])).toBe("");
  });

  test("an in-place session at the repository's root; the next turn counts only its own files", async () => {
    const { llm, manager } = setup();
    llm.reply(bash("echo extra >> a.txt"), { text: ["First."] });
    const s = await manager.create({ cwd: repo, prompt: "one", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(manager, s.id);
    expect(changesOf(manager, s.id).map(brief)).toEqual([["a.txt:modified:+1:-0"]]);

    llm.reply(bash("echo b > b.txt"), { text: ["Second."] });
    manager.prompt(s.id, "two");
    await until(() => changesOf(manager, s.id).length === 2 && manager.get(s.id)?.status === "done", "second turn");
    expect(changesOf(manager, s.id).map(brief)).toEqual([["a.txt:modified:+1:-0"], ["b.txt:added:+1:-0"]]);
  });

  test("an in-place session in a subfolder: paths are from the repository's top", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub", "k.txt"), "k\n");
    const { llm, manager } = setup();
    llm.reply(bash("echo more >> k.txt"), { text: ["ok"] });
    const s = await manager.create({ cwd: join(repo, "sub"), prompt: "go", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(manager, s.id);
    // k.txt was untracked before the turn: it counts only the line the turn added.
    expect(changesOf(manager, s.id).map(brief)).toEqual([["sub/k.txt:modified:+1:-0"]]);
  });

  test("a turn that changes nothing has no changes, nor an event", async () => {
    const { llm, manager, events } = setup();
    llm.reply(bash("cat a.txt"), { text: ["Read it."] });
    const s = await manager.create({ cwd: repo, prompt: "read", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(manager, s.id);
    expect(changesOf(manager, s.id)).toEqual([]);
    expect(events.some((e) => e.t === "turnChanges")).toBe(false);
  });

  test("a folder out of git and a session without a folder have none", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    const { llm, manager, events } = setup();
    llm.reply(bash("echo x > f.txt"), { text: ["ok"] });
    const p = await manager.create({ cwd: plain, prompt: "go", model: "m", permissionMode: "bypass", inPlace: true });
    expect((await settled(manager, p.id)).status).toBe("done");
    expect(changesOf(manager, p.id)).toEqual([]);

    llm.reply(bash("echo x > f.txt"), { text: ["ok"] });
    const scratch = await manager.create({ cwd: "", scratch: true, prompt: "go", model: "m", permissionMode: "bypass" });
    expect((await settled(manager, scratch.id)).status).toBe("done");
    expect(changesOf(manager, scratch.id)).toEqual([]);
    expect(events.some((e) => e.t === "turnChanges")).toBe(false);
  });

  test("turnChanges: false (the default of a bare manager) turns them off", async () => {
    const { llm, manager } = setup({ turnChanges: false });
    llm.reply(bash("echo x > f.txt"), { text: ["ok"] });
    const s = await manager.create({ cwd: repo, prompt: "go", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(manager, s.id);
    expect(changesOf(manager, s.id)).toEqual([]);
  });
});

describe("restart", () => {
  test("a turn's changes are saved with its reply and come back after a restart", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm.reply(bash("echo new > n.txt"), { text: ["ok"] });
    const s = await first.manager.create({ cwd: repo, prompt: "go", model: "m", permissionMode: "bypass" });
    await settled(first.manager, s.id);
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
        return rec.status === "done" ? rec : undefined;
      } catch {
        return undefined;
      }
    }, "saved");
    const before = changesOf(first.manager, s.id);
    expect(before.map(brief)).toEqual([["n.txt:added:+1:-0"]]);
    await first.manager.shutdown();

    const second = setup({ store });
    await second.manager.restore();
    expect(changesOf(second.manager, s.id)).toEqual(before);
  });
});

describe("protocol", () => {
  test("version 14 has turn changes; 13 does not", () => {
    expect(TURN_CHANGES_PROTOCOL).toBe(14);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(TURN_CHANGES_PROTOCOL);
    expect(supportsTurnChanges(compareProtocol(TURN_CHANGES_PROTOCOL))).toBe(true);
    expect(supportsTurnChanges(compareProtocol(TURN_CHANGES_PROTOCOL - 1))).toBe(false);
    expect(supportsTurnChanges(null)).toBe(false);
  });
});

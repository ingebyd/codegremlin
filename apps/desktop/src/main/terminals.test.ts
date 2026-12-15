// @vitest-environment node
// PANEL-094: the user's shells in main. Real ptys (node-pty) running /bin/sh in a temp folder: start in the
// session's folder, input and output, size, ending on close, on window close, on a deleted session and on quit.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node-pty";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { IPC } from "../shared/api";
import { TERMINAL_FLOW, TerminalManager, terminalEnv, userShell, type PtyLike, type TerminalOwner } from "./terminals";

class Owner implements TerminalOwner {
  destroyed = false;
  out = new Map<string, string>();
  exits = new Map<string, number>();
  private waiters: (() => void)[] = [];
  constructor(readonly id: number) {}
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, ...args: unknown[]) {
    const [id, x] = args as [string, unknown];
    if (channel === IPC.terminalData) this.out.set(id, (this.out.get(id) ?? "") + (x as string));
    if (channel === IPC.terminalExit) this.exits.set(id, x as number);
    for (const w of this.waiters.splice(0)) w();
  }
  /** Waits until `check` holds (output or exit came), at most 5 s. */
  async until(check: () => boolean): Promise<void> {
    const end = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out; output: ${JSON.stringify([...this.out.values()])}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }
}

let folder: string;
let other: string;
let sessions: Map<string, string>;
let manager: TerminalManager;
const spawned: PtyLike[] = [];

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "gremlin-term-")));
  other = realpathSync(mkdtempSync(join(tmpdir(), "gremlin-term-other-")));
  sessions = new Map([
    ["s1", folder],
    ["s2", other],
  ]);
  manager = new TerminalManager({
    spawn: (file, _args, options) => {
      // /bin/sh without -l: a plain shell keeps the output predictable.
      const pty = spawn(file, [], options);
      spawned.push(pty);
      return pty;
    },
    folderOf: (id) => sessions.get(id) ?? null,
    // A known prompt: no inherited prompt hook or startup file may change it (the size test waits for it).
    shell: () => {
      const { PROMPT_COMMAND: _hook, ENV: _startup, ...env } = terminalEnv();
      return { file: "/bin/sh", args: ["-l"], env: { ...env, PS1: "$ " }, name: "sh" };
    },
    killAfterMs: 500,
  });
});

afterEach(async () => {
  await manager.closeAll();
  rmSync(folder, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

function opened(r: ReturnType<TerminalManager["open"]>): string {
  if (!r.ok) throw new Error(`not opened: ${r.code}`);
  return r.id;
}

describe("start", () => {
  test("the shell runs in the session's folder; input goes in, output comes back to its window", async () => {
    const owner = new Owner(1);
    const r = manager.open(owner, "s1", 80, 24);
    expect(r).toMatchObject({ ok: true, shell: "sh", folder });
    const id = opened(r);
    manager.write(owner, id, "pwd; echo mark-$((40+2))\r");
    await owner.until(() => (owner.out.get(id) ?? "").includes("mark-42"));
    expect(owner.out.get(id)).toContain(folder);
  });

  test("an unknown session, a missing folder: an error code, no shell", () => {
    const owner = new Owner(1);
    expect(manager.open(owner, "nope", 80, 24)).toEqual({ ok: false, code: "session_unknown" });
    sessions.set("gone", join(folder, "missing"));
    expect(manager.open(owner, "gone", 80, 24)).toMatchObject({ ok: false, code: "folder_missing" });
    expect(manager.size).toBe(0);
  });

  test("a shell that does not start: spawn_failed", () => {
    const m = new TerminalManager({
      spawn: () => {
        throw new Error("posix_spawnp failed.");
      },
      folderOf: () => folder,
      shell: () => ({ file: "/bin/sh", args: ["-l"], env: {}, name: "sh" }),
    });
    expect(m.open(new Owner(1), "s1", 80, 24)).toEqual({ ok: false, code: "spawn_failed", detail: "posix_spawnp failed." });
  });
});

test("size: open with one size, resize to another; `stty size` sees it", async () => {
  const owner = new Owner(1);
  const id = opened(manager.open(owner, "s1", 100, 30));
  // Resize only once the shell is back at its prompt: `size-42` (the typed text echoes `$((40+2))`, not 42),
  // then a prompt after it. Under load a resize sent earlier, while `stty` or the shell between commands
  // still ran, was sometimes lost for good: every later `stty size` said 30 100. Sent after the prompt it
  // never was (POLISH-154).
  manager.write(owner, id, "stty size; echo size-$((40+2))\r");
  await owner.until(() => /size-42\r\n[^]*\$ /.test(owner.out.get(id) ?? ""));
  expect(owner.out.get(id)).toContain("30 100");
  manager.resize(owner, id, 132, 40);
  manager.write(owner, id, "stty size\r");
  await owner.until(() => (owner.out.get(id) ?? "").includes("40 132"));
});

describe("ending", () => {
  test("close: the shell exits and its window hears it; nothing more reaches it", async () => {
    const owner = new Owner(1);
    const id = opened(manager.open(owner, "s1", 80, 24));
    manager.close(owner, id);
    await owner.until(() => owner.exits.has(id));
    expect(manager.size).toBe(0);
    manager.write(owner, id, "echo x\r");
  });

  test("`exit` typed in the shell: the exit code comes to the window", async () => {
    const owner = new Owner(1);
    const id = opened(manager.open(owner, "s1", 80, 24));
    manager.write(owner, id, "exit 3\r");
    await owner.until(() => owner.exits.has(id));
    expect(owner.exits.get(id)).toBe(3);
  });

  test("another window cannot type into, resize or close a shell", async () => {
    const a = new Owner(1);
    const b = new Owner(2);
    const id = opened(manager.open(a, "s1", 80, 24));
    manager.close(b, id);
    manager.write(b, id, "exit\r");
    manager.write(a, id, "echo still-$((1+1))\r");
    await a.until(() => (a.out.get(id) ?? "").includes("still-2"));
    expect(manager.size).toBe(1);
  });

  test("the window closes: its shells end, another window's stay", async () => {
    const a = new Owner(1);
    const b = new Owner(2);
    const ids = [opened(manager.open(a, "s1", 80, 24)), opened(manager.open(a, "s2", 80, 24))];
    const kept = opened(manager.open(b, "s1", 80, 24));
    manager.closeOwner(1);
    await a.until(() => ids.every((id) => a.exits.has(id)));
    expect(manager.size).toBe(1);
    expect(b.exits.has(kept)).toBe(false);
  });

  test("a deleted session: its shells end", async () => {
    const owner = new Owner(1);
    const gone = opened(manager.open(owner, "s1", 80, 24));
    const kept = opened(manager.open(owner, "s2", 80, 24));
    manager.retainSessions(new Set(["s2"]));
    await owner.until(() => owner.exits.has(gone));
    expect(owner.exits.has(kept)).toBe(false);
  });

  test("closeSession waits for every shell of the session, also one already closing and one of another window (WIN-247)", async () => {
    const a = new Owner(1);
    const b = new Owner(2);
    const closing = opened(manager.open(a, "s1", 80, 24));
    const elsewhere = opened(manager.open(b, "s1", 80, 24));
    const kept = opened(manager.open(a, "s2", 80, 24));
    manager.close(a, closing);
    await manager.closeSession("s1");
    expect([a.exits.has(closing), b.exits.has(elsewhere), a.exits.has(kept)]).toEqual([true, true, false]);
    expect(manager.size).toBe(1);
    await manager.closeSession("none");
  });

  test("closeSession does not wait for ever; what node-pty keeps is released once the shell exited", async () => {
    let exit!: (e: { exitCode: number }) => void;
    const pty = { pid: 1, kill: () => {}, onData: () => ({ dispose() {} }), onExit: (l: typeof exit) => ((exit = l), { dispose() {} }) } as unknown as PtyLike;
    const released: PtyLike[] = [];
    const stuck = new TerminalManager({ spawn: () => pty, folderOf: () => folder, shell: () => ({ file: "/bin/sh", args: [], env: {}, name: "sh" }), release: (p) => void released.push(p) });
    opened(stuck.open(new Owner(1), "s1", 80, 24));
    await stuck.closeSession("s1", 20);
    expect(released).toEqual([]);
    exit({ exitCode: 0 });
    expect(released).toEqual([pty]);
  });

  test("quit: every shell ends, then no new one opens", async () => {
    const owner = new Owner(1);
    opened(manager.open(owner, "s1", 80, 24));
    opened(manager.open(owner, "s2", 80, 24));
    await manager.closeAll();
    expect(manager.size).toBe(0);
    expect(manager.open(owner, "s1", 80, 24)).toMatchObject({ ok: false, code: "spawn_failed" });
  });

  test("a shell that ignores SIGHUP is killed", async () => {
    const owner = new Owner(1);
    const id = opened(manager.open(owner, "s1", 80, 24));
    manager.write(owner, id, "trap '' HUP; echo trapped\r");
    await owner.until(() => (owner.out.get(id) ?? "").includes("trapped\r\n"));
    manager.close(owner, id);
    await owner.until(() => owner.exits.has(id));
  });
});

test("environment and shell: no Electron variables, a terminal type, a UTF-8 locale; $SHELL when it runs", () => {
  const env = terminalEnv({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1", ELECTRON_RENDERER_URL: "http://x", GREMLIN_TOKEN: "secret", GREMLIN_PORT: "1" });
  expect(env).toEqual({ PATH: "/usr/bin", TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "CodeGremlin", LANG: "en_US.UTF-8" });
  // It is the user's own shell: its settings stay.
  expect(terminalEnv({ CDPATH: "/w", GREMLIN_HOME: "/h" })).toMatchObject({ CDPATH: "/w", GREMLIN_HOME: "/h" });
  expect(terminalEnv({ LANG: "ru_RU.UTF-8" }).LANG).toBe("ru_RU.UTF-8");
  expect(userShell({ SHELL: "/bin/sh" })).toBe("/bin/sh");
  expect(userShell({ SHELL: "/no/such/shell" })).not.toBe("/no/such/shell");
  expect(userShell({ SHELL: "zsh" })).toMatch(/^\//);
});

test("flow control: a shell that runs ahead of its screen pauses until the screen acknowledges", () => {
  let emit: (d: string) => void = () => {};
  const calls: string[] = [];
  const fakePty: PtyLike = {
    pid: 1,
    onData: (l) => ((emit = l), { dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write() {},
    resize() {},
    kill() {},
    pause: () => void calls.push("pause"),
    resume: () => void calls.push("resume"),
  };
  const m = new TerminalManager({ spawn: () => fakePty, folderOf: () => folder, shell: () => ({ file: "/bin/sh", args: ["-l"], env: {}, name: "sh" }) });
  const owner = new Owner(1);
  const other = new Owner(2);
  const id = opened(m.open(owner, "s1", 80, 24));
  const chunk = "x".repeat(TERMINAL_FLOW.high / 4);
  for (let i = 0; i < 4; i++) emit(chunk);
  expect(calls).toEqual([]);
  emit("y");
  expect(calls).toEqual(["pause"]);
  m.ack(other, id, TERMINAL_FLOW.high);
  m.ack(owner, id, chunk.length);
  expect(calls).toEqual(["pause"]);
  m.ack(owner, id, chunk.length * 3);
  expect(calls).toEqual(["pause", "resume"]);
  expect(owner.out.get(id)?.length).toBe(TERMINAL_FLOW.high + 1);
});

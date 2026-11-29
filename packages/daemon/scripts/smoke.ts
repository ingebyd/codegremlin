// Starts a compiled daemon (scripts/compile.ts) the way the packaged app does: a temporary GREMLIN_HOME,
// its own token and port. Checks that it publishes daemon.json and that a client gets `init`, then stops
// it and removes the folder. Never touches ~/.code-gremlin.
// Usage: `bun scripts/smoke.ts [path to code-gremlin-daemon]` (default: dist/<this machine's arch>).
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../../client/src/client.ts";

const binary = process.argv[2] ?? join(import.meta.dir, "..", "dist", process.arch, "code-gremlin-daemon");
const home = mkdtempSync(join(tmpdir(), "gremlin-smoke-"));
const token = randomBytes(32).toString("hex");

const port = await new Promise<number>((resolve, reject) => {
  const srv = createServer();
  srv.once("error", reject);
  srv.listen(0, "127.0.0.1", () => {
    const addr = srv.address();
    srv.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
  });
});

const child = Bun.spawn([binary], {
  env: { ...process.env, GREMLIN_HOME: home, GREMLIN_TOKEN: token, GREMLIN_PORT: String(port), GREMLIN_ALLOWED_ORIGINS: "file://" },
  stdout: "inherit",
  stderr: "inherit",
});

let failure: string | null = null;
let client: DaemonClient | null = null;
try {
  const deadline = Date.now() + 15_000;
  let info: { pid: number; port: number } | null = null;
  while (!info) {
    if (child.exitCode !== null) throw new Error(`daemon exited early with ${child.exitCode}`);
    if (Date.now() > deadline) throw new Error("no daemon.json in 15 s");
    try {
      info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    } catch {
      await Bun.sleep(100);
    }
  }
  if (info.pid !== child.pid || info.port !== port) throw new Error(`daemon.json is not ours: ${JSON.stringify(info)}`);
  const c = new DaemonClient({ url: `ws://127.0.0.1:${port}`, token });
  client = c;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no init in 10 s: ${JSON.stringify(c.getState().connection)}`)), 10_000);
    const check = () => {
      if (c.getState().connection.status !== "connected") return;
      clearTimeout(timer);
      resolve();
    };
    c.subscribe(check);
    c.start();
    check();
  });
  console.log(`ok: ${binary} answered init on port ${port} (pid ${child.pid}, GREMLIN_HOME ${home})`);
} catch (err) {
  failure = err instanceof Error ? err.message : String(err);
} finally {
  client?.stop();
  child.kill("SIGTERM");
  const killer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await child.exited;
  clearTimeout(killer);
  rmSync(home, { recursive: true, force: true });
}
if (failure) {
  console.error(`smoke failed: ${failure}`);
  process.exit(1);
}

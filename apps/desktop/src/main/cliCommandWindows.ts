// The `gremlin` command on Windows (WIN-249): `<app>\bin\gremlin.exe`, the daemon's own file under the command's name
// (packages/daemon/src/bin.ts), so PowerShell, cmd and Git Bash start it without a script between that would take the
// arguments apart. «Установить» puts that folder into the user's PATH and «Удалить» takes it out, through the daemon's
// `setup path`: it keeps the type of the value and every other entry. An update replaces the folder in place.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { addToPath, commandFolder, commandIn, daemonIn, linkCommand, removeFromPath } from "@code-gremlin/client/node";
import type { CliCommandErrorCode, CliCommandResult, CliCommandState } from "../shared/api";
import { runProgram, type Run } from "./updaterWindows";

const PATH_MS = 15_000;

export class WindowsCliCommand {
  private readonly app: string | null;

  /** `execPath`: the packaged app's program; null in a dev run. */
  constructor(
    execPath: string | null,
    private readonly version: string,
    private readonly run: Run = runProgram,
    /** The app's own variables, which its terminal tabs get: Windows tells only Explorer of a new PATH. */
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.app = execPath && dirname(execPath);
  }

  private async path(app: string, action: "has" | "add" | "remove"): Promise<boolean> {
    const { code, out } = await this.run(daemonIn(app), ["setup", "path", action, commandFolder(app)], PATH_MS);
    if (code !== 0) throw new Error(out || `exit ${code}`);
    return out === "true";
  }

  async state(): Promise<CliCommandState> {
    const { app } = this;
    if (!app) return { state: "disabled", reason: "dev" };
    const path = commandIn(app);
    const base = { path, binDir: commandFolder(app), onPath: true, pathLine: "" };
    if (!(await this.path(app, "has")) || !existsSync(path)) return { state: "absent", ...base };
    return { state: "installed", ...base, version: this.version, appPath: app, current: true };
  }

  install = () =>
    this.change("write_failed", async (app) => {
      await linkCommand(app);
      await this.path(app, "add");
      this.env.PATH = addToPath(this.env.PATH ?? "", commandFolder(app));
    });

  remove = () => this.change("remove_failed", async (app) => {
      await this.path(app, "remove");
      this.env.PATH = removeFromPath(this.env.PATH ?? "", commandFolder(app));
    });

  private async change(code: CliCommandErrorCode, act: (app: string) => Promise<void>): Promise<CliCommandResult> {
    if (!this.app) return { ok: false, code: "dev" };
    try {
      await act(this.app);
      return { ok: true };
    } catch (err) {
      return { ok: false, code, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}

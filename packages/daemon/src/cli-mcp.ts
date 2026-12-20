// `gremlin mcp` (CLI-260): the global MCP servers of the settings from the command line, in the words of `claude mcp`, so
// an installer (a game client, a tool's setup script) adds its server the way it does for Claude Code and Codex. Every
// change goes through the daemon (`mcp.add`, `mcp.remove`): the app and running sessions see it at once, and
// `config.json` is written by its one writer.
//
//   gremlin mcp list
//   gremlin mcp get <name>
//   gremlin mcp add [--direct] [--env KEY=VALUE]... [--secret-env KEY=VALUE]... <name> -- <command> [args...]
//   gremlin mcp add [--direct] --transport http|sse [--header "Name: value"]... <name> <url>
//
// Header values and --secret-env values go to the key store (`secretHeaders`, `secretEnv`): config.json, the app
// and `mcp get` see only their names. --env values are plain, as in .mcp.json. --direct (MCP-183) gives the model the
// server's tools as its own tools, never through Code Mode: for a client a small model must find without a search.
//   gremlin mcp remove <name>
import { parseArgs } from "node:util";
import { isServerName } from "./mcp/config.ts";
import type { McpServerInfo, McpServerInput, ServerMessage } from "./protocol.ts";

export type McpCommand =
  | { kind: "list" }
  | { kind: "get"; name: string }
  | { kind: "add"; name: string; server: McpServerInput }
  | { kind: "remove"; name: string };

export const MCP_USAGE = `Usage:
  gremlin mcp list                                              list the global MCP servers of the settings
  gremlin mcp get <name>                                        show one server (exit 1 when there is none)
  gremlin mcp add [--direct] [--env KEY=VALUE]... [--secret-env KEY=VALUE]... <name> -- <command> [args...]
                                                                add a stdio server, global (every session)
  gremlin mcp add [--direct] --transport http|sse [--header "Name: value"]... <name> <url>
                                                                add an HTTP or SSE server
--secret-env values and every --header value are kept in the key store, never in config.json; --env values are plain.
--direct: the model always gets the server's tools as its own tools, also when the rest go through Code Mode.
  gremlin mcp remove <name>                                     remove a server
Options: --url <ws-url> (daemon address, as for a run). Changes go through the daemon: the app and running sessions
see them at once. Project servers (.mcp.json) are not changed here.`;

/** First protocol whose daemon keeps `direct` of a server (MCP-183). */
export const DIRECT_PROTOCOL = 62;

const ENV = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const HEADER = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):\s*(.*)$/s;

/** Parses the words after `mcp`. Throws a one-line message on bad input. */
export function parseMcpArgs(argv: string[]): { command: McpCommand; url?: string } {
  const dash = argv.indexOf("--");
  const head = dash === -1 ? argv : argv.slice(0, dash);
  const tail = dash === -1 ? [] : argv.slice(dash + 1);
  const { values, positionals } = parseArgs({
    args: head,
    options: {
      env: { type: "string", short: "e", multiple: true },
      "secret-env": { type: "string", multiple: true },
      header: { type: "string", short: "H", multiple: true },
      transport: { type: "string", short: "t" },
      scope: { type: "string", short: "s" },
      url: { type: "string" },
      direct: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const url = values.url;
  if (url !== undefined && !/^wss?:\/\/[^/\s]+/.test(url)) throw new Error(`--url must be a ws:// address, got "${url}"`);
  // `claude mcp add --scope user` is the same place as ours; any other scope is not.
  if (values.scope !== undefined && values.scope !== "user" && values.scope !== "global") throw new Error("only global servers are managed here: --scope user");
  const [action, ...rest] = positionals;
  const addOnly = values.env?.length || values["secret-env"]?.length || values.header?.length || values.transport !== undefined || values.direct || tail.length;
  if (action !== "add" && addOnly) throw new Error(`mcp ${action ?? ""}: --env, --secret-env, --header, --transport, --direct and a command work only with add`.replace("  ", " "));
  const nameOf = (word: string | undefined): string => {
    if (word === undefined || !word.trim()) throw new Error("a server name is missing");
    if (!isServerName(word)) throw new Error(`bad server name "${word}": letters, digits, - and _ only, up to 64, no __`);
    return word;
  };
  switch (action) {
    case "list":
      if (rest.length) throw new Error("mcp list takes no words");
      return { command: { kind: "list" }, url };
    case "get":
    case "remove":
      if (rest.length !== 1) throw new Error(`mcp ${action} takes one server name`);
      return { command: { kind: action, name: nameOf(rest[0]) }, url };
    case "add": {
      const name = nameOf(rest[0]);
      const transport = values.transport ?? "stdio";
      if (transport === "stdio") {
        if (values.header?.length) throw new Error("--header works only with --transport http or sse");
        // `add <name> <command> [args]` without `--` is accepted too, as long as no argument looks like an option.
        const words = tail.length ? tail : rest.slice(1);
        if (tail.length && rest.length > 1) throw new Error("put the command after -- and nothing else before it");
        const [command, ...args] = words;
        if (command === undefined || !command.trim()) throw new Error("a command is missing: gremlin mcp add <name> -- <command> [args...]");
        const server: McpServerInput = { type: "stdio", command, args };
        // One name in both lists is refused: the server would get only one of the values.
        const seen = new Set<string>();
        if (values.env?.length) server.env = pairs(values.env, ENV, "--env needs KEY=VALUE", false, seen);
        if (values["secret-env"]?.length) {
          const secrets = pairs(values["secret-env"], ENV, "--secret-env needs KEY=VALUE", false, seen);
          secretValues("--secret-env", secrets);
          server.secretEnv = secrets;
        }
        if (values.direct) server.direct = true;
        return { command: { kind: "add", name, server }, url };
      }
      if (transport !== "http" && transport !== "sse") throw new Error("--transport must be stdio, http or sse");
      if (values.env?.length || values["secret-env"]?.length) throw new Error("--env and --secret-env work only with a stdio server");
      if (tail.length || rest.length !== 2) throw new Error(`mcp add --transport ${transport} takes a name and a URL`);
      const server: McpServerInput = { type: transport, url: rest[1]! };
      // Every header value is kept as a secret: no rule by name tells a credential (X-JFrog-Art-Api) from a plain one.
      if (values.header?.length) {
        const secrets = pairs(values.header, HEADER, '--header needs "Name: value"', true);
        secretValues("--header", secrets);
        server.secretHeaders = secrets;
      }
      if (values.direct) server.direct = true;
      return { command: { kind: "add", name, server }, url };
    }
    case undefined:
      throw new Error("mcp needs an action: list, get, add or remove");
    default:
      throw new Error(`no mcp action "${action}": list, get, add or remove`);
  }
}

/**
 * The key store keeps a value trimmed and on one line (keystore.ts `checkKey`): one it would change is refused here, by
 * name only, so the server never gets another value than the one given.
 */
function secretValues(flag: string, map: Record<string, string>): void {
  for (const [k, v] of Object.entries(map)) {
    // eslint-disable-next-line no-control-regex
    if (!v || v !== v.trim() || v.length > 4096 || /[\x00-\x1f\x7f]/.test(v)) {
      throw new Error(`${flag} ${k}: a secret value must be 1 to 4096 characters, with no spaces at its ends and no line breaks`);
    }
  }
}

/**
 * KEY=VALUE or "Name: value" pairs. A bad one is named by its place, never by its text: it may hold a credential that
 * would land in an installer's log. A repeated name is refused (headers: whatever the case, as the server would get one).
 */
function pairs(list: string[], re: RegExp, message: string, anyCase: boolean, seen = new Set<string>()): Record<string, string> {
  const out: Record<string, string> = {};
  list.forEach((item, i) => {
    const m = re.exec(item);
    if (!m) throw new Error(`${message} (value ${i + 1} is not)`);
    // A plain object drops it (it sets the prototype), so the value would vanish without a word.
    if (m[1] === "__proto__") throw new Error(`${message.split(" ")[0]}: the name __proto__ is not allowed`);
    const key = anyCase ? m[1]!.toLowerCase() : m[1]!;
    if (seen.has(key)) throw new Error(`${message.split(" ")[0]} ${m[1]} is given twice`);
    seen.add(key);
    out[m[1]!] = m[2]!;
  });
  return out;
}

/** One server as text: a line per field, the command line as `claude mcp get` shows it. */
export function formatServer(s: McpServerInfo): string {
  const lines = [`${s.name}:`, `  scope: ${s.scope}`, `  type: ${s.transport}`];
  if (s.command !== undefined) lines.push(`  command: ${s.command}`);
  // As JSON: an argument with a space or an empty one stays visible as itself.
  if (s.args?.length) lines.push(`  args: ${JSON.stringify(s.args)}`);
  for (const [k, v] of Object.entries(s.env ?? {})) lines.push(`  env: ${k}=${v}`);
  for (const k of s.secretEnv ?? []) lines.push(`  env: ${k}=(secret)`);
  if (s.url !== undefined) lines.push(`  url: ${s.url}`);
  for (const [k, v] of Object.entries(s.headers ?? {})) lines.push(`  header: ${k}: ${v}`);
  for (const k of s.secretHeaders ?? []) lines.push(`  header: ${k}: (secret)`);
  if (s.connector !== undefined) lines.push(`  connector: ${s.connector}`);
  if (s.projects?.length) lines.push(`  projects: ${s.projects.join(", ")}`);
  if (s.direct) lines.push("  direct: true");
  return `${lines.join("\n")}\n`;
}

/** Talks to the daemon for one command. Resolves with the exit code: 0 done, 1 refused or no such server, 5 no daemon. */
export function runMcp(
  command: McpCommand,
  url: string,
  token: string,
  out: (s: string) => void,
  err: (s: string) => void,
  /** Called with the daemon's protocol version on `init` (the CLI's warning about another version). */
  onProtocol: (version: unknown) => void = () => {},
  /** How long the daemon has to answer; then exit 5 (for a change: its outcome is unknown). */
  timeoutMs = 30_000,
): Promise<number> {
  return new Promise<number>((resolveExit) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      err(`gremlin: bad daemon address: ${url}\n`);
      return resolveExit(2);
    }
    let finished = false;
    let sent = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      ws.close();
      resolveExit(code);
    };
    const timer = setTimeout(() => {
      const change = sent && (command.kind === "add" || command.kind === "remove");
      err(`gremlin: the daemon did not answer in ${Math.round(timeoutMs / 1000)}s${change ? "; the change may or may not be made, check with gremlin mcp get" : ""}\n`);
      finish(5);
    }, timeoutMs);
    const reqId = "cli-mcp-config";
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "hello", token })));
    ws.addEventListener("error", () => {
      err(`gremlin: cannot connect to the daemon at ${url}\n`);
      finish(5);
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("gremlin: the daemon closed the connection\n");
      finish(5);
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as ServerMessage;
      switch (msg.t) {
        case "init":
          onProtocol(msg.protocolVersion);
          // A daemon before protocol 62 drops `direct` without a word: the server would be added without it.
          if (command.kind === "add" && command.server.direct && !(typeof msg.protocolVersion === "number" && msg.protocolVersion >= DIRECT_PROTOCOL)) {
            err("gremlin: this Code Gremlin is too old for --direct (it needs protocol 62); update the app, then add the server again\n");
            return finish(1);
          }
          sent = true;
          if (command.kind === "add") ws.send(JSON.stringify({ t: "mcp.add", reqId, name: command.name, server: command.server }));
          else if (command.kind === "remove") ws.send(JSON.stringify({ t: "mcp.remove", reqId, name: command.name }));
          else ws.send(JSON.stringify({ t: "mcp.list", reqId }));
          return;
        case "error":
          // A failed `hello` has no `reqId`: the daemon closes right after it.
          if (msg.reqId !== reqId && msg.reqId !== undefined) return;
          if (command.kind === "remove" && msg.code === "unknown_mcp_server") err(`gremlin: no MCP server "${command.name}"\n`);
          else err(`error: ${msg.code}${msg.params && Object.keys(msg.params).length ? ` ${JSON.stringify(msg.params)}` : ""}${msg.detail ? `\n  detail: ${msg.detail}` : ""}\n`);
          return finish(1);
        case "mcpServers": {
          if (msg.reqId !== reqId) return;
          const globals = msg.servers.filter((s) => s.scope === "global");
          if (command.kind === "get") {
            const one = globals.find((s) => s.name === command.name);
            if (!one) {
              err(`gremlin: no MCP server "${command.name}"\n`);
              return finish(1);
            }
            out(formatServer(one));
            return finish(0);
          }
          if (!globals.length) out("no MCP servers\n");
          for (const s of globals) out(`${s.name}  ${s.transport}  ${s.transport === "stdio" ? JSON.stringify([s.command, ...(s.args ?? [])]) : (s.url ?? "")}\n`);
          return finish(0);
        }
        case "mcpServerSaved":
          if (msg.reqId !== reqId) return;
          out(`added MCP server ${msg.server.name}\n`);
          return finish(0);
        case "mcpServerRemoved":
          if (msg.reqId !== reqId) return;
          out(`removed MCP server ${msg.name}\n`);
          return finish(0);
      }
    });
  });
}

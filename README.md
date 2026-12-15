# Code Gremlin

Code Gremlin is a desktop coding agent for macOS and Windows, tuned for local LLMs and able to work with cloud
models through their APIs.

Its main feature is **chips**: the agent moves independent subtasks into background sessions. Each
chip works in its own git worktree and branch, the sidebar shows chips as a tree under their parent
session with their status, and a finished chip reports back to its parent, which goes on with the
result. You can open any chip, read its transcript and talk to it directly.

Other parts:

- connections to local model servers (llama.app, LM Studio, Ollama, llama-server or any OpenAI
  compatible server) and cloud providers (Anthropic, OpenAI and others); the app finds running
  llama.app and LM Studio servers by itself and lists their downloaded models;
- three conversation formats: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages;
- three permission modes: Ask, Auto (safe commands run, the rest ask) and Bypass;
- MCP servers, with an optional Code Mode for many tools;
- context compaction for long sessions;
- Russian and English interface.

Code Gremlin does not run models itself: an external server runs them, and the app connects to it
over its API.

## Requirements

- macOS on Apple Silicon (arm64), or Windows 11 x64.
- A model server or a cloud key, one of:
  - llama.app or [LM Studio](https://lmstudio.ai) running locally (or another
    OpenAI compatible server such as Ollama or llama-server);
  - an API key of a cloud provider (Anthropic, OpenAI and others).
- git, for chips (each chip works in a git worktree of your project). On Windows install
  [Git for Windows](https://git-scm.com/downloads/win): the agent runs its commands in Git Bash.

## Install from a release

Releases for macOS have tags like `v0.11.5`, releases for Windows `win-v0.1.0`; each system has its own version numbers.

### macOS

1. Download the archive from the [Releases](https://github.com/ingebyd/codegremlin/releases) page.
2. Unpack it and move `Code Gremlin.app` to Applications.
3. Open the app as usual: it is signed with a Developer ID and notarized by Apple, so macOS only asks
   once whether to open an app downloaded from the internet. Releases up to 0.10.1 were unsigned:
   for one of those, open it once, then choose **Open Anyway** in System Settings, Privacy & Security.
4. Start the app, add a connection to your model server (or a cloud key) in the settings, pick a
   model and a project folder, and write a task.

### Windows

1. Download `code-gremlin-<version>-win-x64-setup.exe` from the newest `win-v` release.
2. Run it. It installs for your user only, without administrator rights.
3. The app is not signed. SmartScreen may warn about an unknown publisher: **More info**, then **Run anyway**, possibly
   again for each new version. With Smart App Control on, Windows may block the app without such a button.

### Updates and data

The app updates itself: it checks the releases of this repository at launch and
every 6 hours (Settings, General, Updates), downloads a newer version in the background and checks
it against the release's `SHA256SUMS`. When it is ready, a badge at the right of Settings in the
sidebar installs it and restarts the app. On macOS the app must run from a folder you can
write to, such as Applications, not from the disk image. On Windows the previous version comes back if a new one does not start.

The data folder is `~/.code-gremlin` (override with `GREMLIN_HOME`): connections, settings and
sessions. API keys are kept in `~/.code-gremlin/secrets.json` with mode 0600, not encrypted. On Windows an
access list keeps the data folder to you, the system and administrators.

## Build from source

You need [pnpm](https://pnpm.io), [Node.js](https://nodejs.org) and [Bun](https://bun.sh).

```
pnpm install
pnpm dev              # the desktop app in development mode, it starts its own daemon
pnpm package          # Code Gremlin.app in apps/desktop/dist, signed if a Developer ID is in the keychain
pnpm package:win      # the Windows x64 installer in apps/desktop/dist/win, made on a Mac
```

Checks:

```
pnpm -r typecheck
pnpm test             # daemon, client and compaction tests
pnpm test:desktop     # desktop app tests
pnpm test:pi          # vendored pi packages, no API keys and no local LLMs needed
```

The daemon alone and its command line client:

```
pnpm daemon
pnpm cli --help
```

Without a running daemon the CLI starts one in the background; it stops by itself after 30 minutes with no client
connected and no work under way. The app attaches to it; a daemon left by an older app version is replaced with the
app's own once nothing runs in it. The installed app has the same
CLI in its daemon binary: `"/Applications/Code Gremlin.app/Contents/Resources/daemon/code-gremlin-daemon" cli --help`.

## Layout

| Path | What it is |
|---|---|
| `apps/desktop` | Electron and React app: the window, starting the daemon, system dialogs |
| `packages/daemon` | the daemon (Bun, TypeScript): sessions, the agent loop, tools, worktrees, model providers, MCP |
| `packages/client` | the client of the daemon protocol (WebSocket, JSON) used by the app |
| `packages/pi-ai`, `packages/pi-agent-core` | vendored forks of pi-mono: the provider layer and the agent loop |
| `packages/fast-jev-compaction` | vendored context compaction library |

## License

Code Gremlin is released under the [MIT License](LICENSE), Copyright (c) 2026 Ingebyd.

The licenses of the third-party software in the app are in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES),
also inside the app at `Code Gremlin.app/Contents/Resources/THIRD_PARTY_NOTICES` (regenerate it with
`pnpm notices` after changing dependencies; `pnpm package` stops while it is out of date).

The daemon executable is built with Bun, which statically links JavaScriptCore from WebKit, licensed
under LGPL-2. Its source is Bun's fork of WebKit at commit
[`00e8255`](https://github.com/oven-sh/WebKit/tree/00e825523d549a556d75985f486e4954af6ab8c7) (the one
Bun 1.3.11 uses). The daemon is built from this repository with
`pnpm --filter @code-gremlin/daemon compile`; you can rebuild it with another build of Bun and replace
the file in `Code Gremlin.app/Contents/Resources/daemon/`.

Vendored packages keep their own licenses:

- `packages/pi-ai` and `packages/pi-agent-core`: MIT, Copyright (c) 2025 Mario Zechner, from
  [pi-mono](https://github.com/badlogic/pi-mono). See [packages/pi-ai/LICENSE](packages/pi-ai/LICENSE)
  and [packages/pi-agent-core/LICENSE](packages/pi-agent-core/LICENSE).
- `packages/fast-jev-compaction`: MIT, from
  [fast-jev-compaction-openrouter](https://github.com/ingebyd/fast-jev-compaction-openrouter), a fork of
  [fast-jev-compaction](https://github.com/tamaratran/fast-jev-compaction). See
  [packages/fast-jev-compaction/LICENSE](packages/fast-jev-compaction/LICENSE).

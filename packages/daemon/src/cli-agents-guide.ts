// `gremlin help agents` (CLI-237): a compact guide for another agent (Claude Code, Codex, a script) that learns the
// command in one call. Kept apart from cli.ts so the machine mode (CLI-235) and `review` (CLI-236, cli-review.ts) can change their
// own parts without touching this text in the same lines; update the guide when their flags or shapes change.

/** A text of the command line for the system it runs on: the texts name the Mac (WIN-249). */
export const forSystem = (text: string, windows = process.platform === "win32"): string =>
  windows ? text.replace(/\bthis(\s+)Mac\b/g, "this$1computer").replace("a macOS coding agent", "a desktop coding agent") : text;

export const AGENTS_GUIDE = `gremlin: the command line of Code Gremlin, a macOS coding agent that runs on local LLMs
(LM Studio, Ollama, oMLX, llama.cpp). Use it to hand a coding task or a question to a local
model, in a folder, and get the answer back; sessions are shared with the Code Gremlin app.

How it runs
  - One daemon serves the app and the CLI. With no daemon running, gremlin starts one in the
    background (it stops after 30 minutes with no client and no work). No app window needed.
  - Every run is an ordinary session: the app shows it in its sidebar with a "CLI" mark.
  - A new session gets a git worktree of <folder>, except with --in-place or without git commits.
  - Nobody answers prompts in a --json run: permission requests are denied (see --mode),
    questions to the user get "no one can answer", a role switch gets "no".

Commands
  gremlin [options] "<task>"                  the same as --cwd . (the task: more than one word)
  gremlin --cwd <folder> [options] "<task>"   start a session in <folder>
  gremlin --session <id> [options] "<text>"   continue a session
  gremlin --resume <id> [options]             continue a stopped session
  gremlin --list                              list sessions
  gremlin --version | --help                  version and protocol; full human help (every flag)
  gremlin help agents                         this guide
  gremlin review [<commit>|<a>..<b>]          review a commit, a range (a...b: from the merge base),
                                              or by default the branch over main (else master)
                                              plus uncommitted work, read-only; --cwd (default .),
                                              --model, --connection, --timeout, --mode only ask;
                                              prints JSON; cloud only with --connection <id>
  gremlin review --base <ref>                 the default target over <ref> instead of main
                                              (its merge base); not with a commit or range

Options of a run (with a task, --cwd, --session or --resume)
  --json            print one JSON object at the end, nothing else on stdout
  --json-stream     print NDJSON events as they come, the result object as the last line
  --timeout <s>     stop the turn after s seconds, exit 4 (also without --json)
  --answer <d>      answer every permission request with once, always or deny (also in --json)
  --wait-tasks      also wait for the session's chips (parallel sub-tasks) and subagents
Options of a new session (a task or --cwd; with --session or --resume they are bad arguments)
  --mode <m>        rights: ask, auto (safe actions allowed) or bypass (everything allowed; only in
                    a throwaway folder). With --json/--json-stream the default is ask, which
                    denies every request; without them, the daemon's default.
  --role <id>       role of the session (see gremlin --help for the ids; default: the daemon's)
  --model <id>      model id (default: the app's default model)
  --connection <id> connection of that model, from the app's settings
  --in-place        work right in <folder> on its current branch, no worktree
  Errors and notes go to stderr, results to stdout. Without --json/--json-stream the output is
  text for a human; put "--" before a task that starts with "-".

Exit codes (with --json or --json-stream; --timeout exits 4 in human mode too)
  0 the turn ended done (also after a denial; a reply cut at its length limit: "lengthCut")
  1 agent error
  2 bad arguments, also an unknown session, role, connection or model
  3 a request was denied (nobody answers) and the turn did not end done
  4 timeout (--timeout)
  5 daemon not reachable (also: the gremlin wrapper cannot find the app)
  130 interrupted (Ctrl+C)

Result object (--json; the last line of --json-stream, with "type": "result")
  {"sessionId": "..." | null, "outcome": "done"|"error"|"bad_arguments"|"denied"|"timeout"|
   "daemon_unreachable"|"interrupted", "exitCode": 0, "status": "done" | null,
   "role": "..." | null, "model": {"connectionId": "...", "modelId": "..."} | null,
   "text": "the last reply of this run, or empty",
   "changedFiles": [{"path", "status": "added"|"modified"|"deleted", "added", "deleted",
                     "binary"?: true}],
   "chips": [{"id", "title", "status", "branch": "..." | null, "recap", "lengthCut"}],
   "usage": {"input", "output", "cacheRead", "cacheWrite", "totalTokens"},
   "denials": [{"kind", "sessionId", "requestId", "reason": "no_user"|"answer_deny", ...}],
   "errors": [{"code", "params"?, "detail"?}], "lengthCut": {"tokens"?, "reasoning"?} | null}
  A denial adds by kind: permission {tool, args, dangerous, reasons: [{code, params}],
  subagent?}; question {question, options}; roleSwitch {from, to, agentReason}.

Stream events (--json-stream: one JSON object per line, field "type")
  session {sessionId}  status {status}  text {delta}  thinking {delta}  tool {name, args}
  toolResult {name, ok, text}  report {title, status, recap, subagent, lengthCut}
  chip {id, title, status, branch, recap, lengthCut}  changes {files}  denied {...a denial}
  error {code, params?, detail?}  lengthCut {tokens?, reasoning?}  result {...}

Review answer (gremlin review: one JSON object on stdout, always)
  {"target": "...", "model": "..." | null, "findings": [{"severity": "high"|"medium"|"low",
   "file": "...", "line": 12, "summary": "...", "scenario": "...", "fix"?: "..."}],
   "summary": "...", "sessionId": "..."}
  On failure: {"target", "model", "sessionId", "outcome", "exitCode",
   "errors": [{"code", "params"?, "detail"?, "raw"?}]}
  Exit 0 for a finished review whatever the number of findings; non-zero only on errors:
  1 the answer was not valid JSON after one repair turn (its text in "raw"), or agent error;
  2 bad ref (also of --base), folder outside git, nothing to review, history a shallow clone
  lacks, no merge base, --base with a commit or range, bad arguments, cloud_needs_connection (the
  default connection is not on this Mac); 3, 4, 5, 130 as above. --timeout: one deadline, git too.
  The reviewer only reads: no commands, edits, memory writes, MCP or web; the CLI gives the diff.

Examples
  gremlin --cwd . --json --timeout 600 "Explain what src/server.ts does, briefly"
  gremlin --cwd ~/proj --in-place --mode auto --json "Fix the failing test in tests/api.test.ts"
  gremlin --session 7f3c --json "Now add a test for the empty input"
  gremlin --cwd . --json-stream "Summarize the README" | jq -c 'select(.type == "text")'
  gremlin --cwd . --json "List the TODOs in src" | jq -r .text
  gremlin review HEAD --timeout 900 | jq '.findings[] | select(.severity == "high")'
  gremlin review --cwd ~/proj main..feature --model qwen3-coder

Environment
  GREMLIN_HOME   data folder (default ~/.code-gremlin)
  GREMLIN_TOKEN  daemon token (default: from $GREMLIN_HOME/daemon.json)`;

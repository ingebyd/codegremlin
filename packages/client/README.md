# client

Daemon protocol client for the GUI (GUI-010): the renderer, and Electron main for the macOS notifications
(CHIP-029, bundled into main by electron-vite). Wire types come from `daemon/src/protocol.ts`
(type-only import); the client knows no UI text: errors and states are codes the UI localizes.

## Core (`client`)

```ts
import { DaemonClient } from "@code-gremlin/client";

const client = new DaemonClient({ port, token }); // or { url, token }
client.subscribe(() => render(client.getState()));
client.start();
```

`getState()` returns an immutable `ClientState`; unchanged parts keep their identity.

- `connection`: `idle` | `connecting { attempt }` | `connected` |
  `reconnecting { attempt, nextAttemptAt, reason: "connect_failed" | "connection_lost" }` |
  `offline { reason: "auth_failed" | "stopped" }`. Retries back off 500 ms x2 up to 15 s
  (`backoff` option); a socket without `init` within 10 s (`handshakeTimeoutMs`) counts as lost;
  `auth_failed` and `stop()` do not retry; `reconnectNow()` retries at once.
- `sessions`: `SessionMeta[]` in daemon order.
- `models`: `{ loaded, models, defaultModel, llmUrl, llmOnline }` from `init`, then from every
  `models` message (the daemon polls the model server and tells clients of any change).
  `ModelInfo.loaded` is set only when the server reports it.
- `transcript`: the open session: `{ sessionId, status: "loading" | "ready" | "error", error?,
  messages, streaming: { text, thinking } | null, toolCalls: { [key]: { key, id, messageIndex,
  name, args, status: "running" | "done" | "error", result? } } }`. The key is
  `toolCallKey(messageIndex, id)` (models may reuse call ids). Calls of a failed or stopped reply,
  and calls left unanswered when the session is no longer running, are `error` without a `result`.
- `errors`: errors nobody awaits (`prompt`, `abort`, daemon errors without a request), each with
  `command` and `sessionId` when known; `dismissError(id)` removes one. `reportError(err, sessionId?)`
  adds the rejection of an awaited command (a `CommandError`, e.g. a failed `rename` or `delete`,
  `not_connected` included) when the UI wants it shown with the others.

Commands:

| Command | Result |
|---|---|
| `create({ cwd, prompt, model?, inPlace?, chipModel? })` | `Promise<string>`: session id, once the session is in `sessions` (after a drop: if the next `init` has it, else `connection_lost`). Default: a new git worktree on `agent/<slug>` (`not_git_repo`, `no_commits`, `cwd_not_found` otherwise); `inPlace: true` works in `cwd` itself; `chipModel` is the model for the session's chips when `start_task` names none (`SessionMeta.chipModel`, absent = the session's model) |
| `open(id)` | `Promise<void>`: snapshot loaded; the transcript follows the session live |
| `closeSession()` | forgets the open session (client only) |
| `prompt(id, text)` | `void`; a failure lands in `errors` |
| `abort(id)` | `void`; stops the run (`stopped`); for a chip the parent gets a report; a failure lands in `errors` |
| `resume(id)` | `void`; continues a `stopped` or `error` session (chip «Продолжить») with a new turn; `not_resumable` otherwise, in `errors` |
| `rename(id, title)` | `Promise<void>`: the new title is in `sessions` (normalized like the daemon does); a later `save_failed` lands in `errors` with `command: "rename"` |
| `refreshModels()` | `Promise<void>`: the fresh `models` arrived |
| `delete(id, { removeWorktree?, removeBranch?, withChips?, chipIds? }?)` | `Promise<void>`: the daemon reported it deleted; a second call while pending shares it. Worktree removed by default, branch kept by default; a failed git step (`git_failed`) keeps the session. A session with chips needs `withChips: true` (else `has_chips` with `count`; the dialog names the chips first); its chips are then deleted first with the same options (`chip_delete_failed` with the chip's id and code keeps the session); `chipIds` (CHIP-028): the chips the dialog named, a different set now is `has_chips` and nothing is deleted |
| `branchStatus(id)` | `Promise<BranchStatus>`: branch, `unmergedCommits` (commits no other branch has), worktree, `dirty` (uncommitted or untracked) and `ignored` (ignored files present); for the delete warning |
| `branchStatusWithChips(id)` | `Promise<{ status, chips, unmergedCommits }>` (CHIP-030): for deleting a session with its chips; each status (the session's, and `chips[]` as `{ id, status }`) counts commits no branch outside the set, tag or remote branch has, so a commit only the session and a chip share is unmerged on both; `unmergedCommits` is the set's total, each commit once; a daemon without `withChips` (older) is `internal`, then ask `branchStatus` of each |
| `merge(id)` | `Promise<MergeResult>`: chip's branch merged into its parent's branch in the parent's worktree; `merge_conflict` (aborted, `params.files`), `session_busy`, `not_a_chip`, `no_branch`, `branch_mismatch`, `merge_failed` |
| `gitInit(cwd)` | `Promise<{ cwd, commit }>`: `git init` plus a first commit "Initial commit" with all the folder's files (`.gitignore` applies); the dialog must say so. `already_git_repo` when the folder is already in a repository (nothing done) |

Chips (CHIP-023): a chip is a session with `parentId`; only the daemon creates them (the agent's
`start_task`). User messages the daemon wrote carry `origin` (`MessageOrigin`): `parent` (a chip's
brief, its first message, and `message_task`), `taskReport` (in the parent: a chip's turn ended, with
`taskId`, `title`, `status`, `branch`, `recap`, `error?`) and `resume`. A deleted chip, running or
idle, reports with `status: "deleted"`, its last `recap` and `branch: null` when its branch went too
(CHIP-030); treat an unknown status like `stopped`.

Stops (CHIP-030): a `stopped` session carries `stop { reason, at }`: `user` (`abort`, also from the
queue; a chip's parent was told), `restart` (the daemon stopped or died with it; after a crash `at` is
when the daemon found it), `delete` (a failed delete stopped it); absent when unknown. The stopped
reply (`error.code` `aborted`) carries the same `stop`, so earlier stops in the transcript keep theirs.

Queue (CHIP-024): each connection runs at most `maxConcurrent` turns at a time (2 local,
8 cloud; `config.json` may change it), roots and chips in one FIFO queue. A `queued` session carries
`queueReason { code, params }` while it waits for its connection; the sidebar shows it as the recap:
`connection_busy` (`connectionId`, `connection`, `limit`): «В очереди»; `connection_offline`
(`connectionId`, `connection`, `url`): «Ждёт <connection>». A session whose server goes down mid-turn
waits too and continues by itself (a `resume` message after the failed reply) once the server is back;
a chip reports to its parent only when its turn really ends. `abort` takes a session out of the queue.

Promises reject with `CommandError { command, error: { code, params?, detail? } }`. Client-side codes:
`not_connected` (no ready connection), `connection_lost` (dropped before the answer). Every command
carries a `reqId`; the daemon echoes it on errors.

After a reconnect the client rebuilds `sessions` and `models` from `init` and opens the open
session again. While the link is down the transcript keeps its messages with `status: "loading"`.
Partial streamed text is shown only for streams whose `streamStart` this connection saw.

Protocol limits (no success reply in the daemon protocol): `prompt` and `abort` report only
failures; `refreshModels()` resolves on the next `models` message, which may be a broadcast or the
reply to an earlier refresh (`models` carries no `reqId`); `rename` to the title the session already
has resolves at once, so an error the daemon sends for it later (e.g. the session was deleted
meanwhile) lands in `errors`.

## React (`client/react`)

```tsx
<DaemonProvider port={port} token={token}>...</DaemonProvider>
// or <DaemonProvider client={client}> for tests and galleries
```

Hooks: `useDaemonClient()` (commands), `useConnection()`, `useSessions()`, `useSession(id)`,
`useModels()` (with `llmOnline`), `useTranscript()`, `useDaemonErrors()`, `useDaemonState(selector)`.

## Tests

`bun test` runs against a real daemon in the process (`src/testing/daemon.ts`: fake LLM,
temporary `GREMLIN_HOME`). React hooks are tested with `react-test-renderer`.

# Upstream: @mariozechner/pi-ai

This package is a vendored fork of `packages/ai` from pi-mono. The package name stays
`@mariozechner/pi-ai` so imports in `packages/daemon` do not change. License: MIT, see `LICENSE`
(copied from the pi-mono repository root, Copyright (c) 2025 Mario Zechner).

| | |
|---|---|
| Repository | https://github.com/badlogic/pi-mono |
| Path | `packages/ai` |
| Tag | `v0.73.1` (the tag of the npm release 0.73.1) |
| Commit | `781152fc24841dc54b22284514604048ebe5e2c9` ("Release v0.73.1") |
| Commit date | 2026-05-07 |
| Imported | 2026-11-20, unmodified, in the commit "Vendor pi-ai and pi-agent-core from pi-mono v0.73.1" |

## Local changes to the source

The source code (`src/`, `test/`, `scripts/`, README, CHANGELOG) is byte-identical to the tag, except:

- **No API key on a redirect to another host** (CONN-043). fetch follows redirects itself and, on a
  redirect to another origin, drops only `Authorization` (Fetch spec; checked on Node 26 and Bun 1.3).
  The Anthropic SDK sends the key as `x-api-key`, so a model server answering 301/302/303/307/308 with
  a `Location` on another host got the key (and, on 307/308, the prompt) sent there.
  - `src/utils/same-origin-redirects.ts` (new): `fetchWithSameOriginRedirects` follows redirects within
    the origin of the request the way fetch does (method and body rules, 20 hops, headers kept) and
    answers a redirect to another origin (scheme, host or port) with the redirect status and the
    plain-text body `Refused to follow a redirect from <origin> to <origin>: ...` plus
    `x-should-retry: false`, so the SDK reports `"<status> Refused to follow a redirect ..."` and does
    not retry.
  - `src/providers/anthropic.ts`: every `new Anthropic(...)` in `createClient` gets
    `fetch: fetchWithSameOriginRedirects`.
    In a browser `redirect: "manual"` gives an opaque response that hides the target, so any redirect
    (even within the origin) answers `400 Refused to follow a redirect ...`; set the base URL to the
    final address there.
  - `openai-responses` and `openai-completions` are unchanged: the OpenAI SDK sends the key as
    `Authorization: Bearer`, which fetch already drops on a cross-origin redirect. Not covered: the
    `cloudflare-ai-gateway` provider of these two adapters puts the key in `cf-aig-authorization`,
    which fetch keeps; that provider is not used by Code Gremlin connections (the daemon prefixes a
    connection id that equals a pi provider name), so it was left as in upstream.
  - `test/redirect-credentials.test.ts` (new): local servers on two ports for all three formats.
- **Tool calls with the same id at different stream indices stay apart** (POLISH-069). Some
  OpenAI-compatible servers repeat one non-empty id for every call of a reply; `ensureToolCallBlock` in
  `src/providers/openai-completions.ts` looked a delta up by id when its index was new and merged the
  second call into the first. The id lookup now applies only when the delta or the block has no index.
  A delta without an index whose id several calls of the reply share (given when the call starts or
  later) fails the reply (POLISH-070): it could belong to any of them. `transformMessages` in
  `src/providers/transform-messages.ts` counts results per id, so two calls sharing an id with one result
  on disk (a batch cut by a crash) still get a synthetic result for the other.
  - `test/openai-completions-repeated-tool-ids.test.ts` (new): a mocked stream with two and three calls
    sharing one id, one call whose later deltas carry its id but no index, index-less deltas of a shared
    id, and `transformMessages` with one and two results for two calls sharing an id.
- **`prompt_cache_key` in Chat by an explicit flag** (POLISH-072). `buildParams` in
  `src/providers/openai-completions.ts` sent `prompt_cache_key` when the base URL contained
  `api.openai.com` (or with long retention the provider supports), so a local server behind such a URL got
  it and a cloud OpenAI behind a proxy URL did not. `OpenAICompletionsCompat` in `src/types.ts` gets
  `sendPromptCacheKey?: boolean`: when set, it alone decides whether the key is sent (still never with
  `cacheRetention: "none"`); unset, the upstream rule applies. The daemon sets it on every Chat model it builds: false
  on a local connection (any URL), true on a cloud one to OpenAI or OpenRouter or with supported long retention, else by the profile. Responses and Messages are unchanged: they never looked
  at the URL for caching.
  - `test/openai-completions-prompt-cache.test.ts`: three cases added at the end (flag false on an
    `api.openai.com` URL, short and long; flag true on a proxy URL; flag true with `cacheRetention: "none"`).
  - `test/openai-completions-thinking-as-text.test.ts`, `test/openai-completions-tool-result-images.test.ts`:
    their full compat fixtures get `sendPromptCacheKey: false` (a `Required` compat needs every flag; neither
    test checks the key).
- **Distinct ids for unsigned text blocks of one reply in Responses** (POLISH-085). `convertResponsesMessages`
  in `src/providers/openai-responses-shared.ts` gave every text block without a `textSignature` the id
  `msg_<message index>`. A reply of another model (the session's model changed) has two such blocks once
  `transformMessages` turns its thinking into text, so two Responses message items shared one id. The first
  unsigned block keeps `msg_<index>`, the next ones get `msg_<index>_<n>`; signed blocks are unchanged.
  - `test/openai-responses-foreign-text-ids.test.ts` (new): an Anthropic reply with thinking and text gives two
    message items with distinct ids.
- **Streamed tool-call arguments are not parsed again on every delta.** Every delta parsed all the arguments
  so far, quadratic in their size: 22 s of CPU for a 100 KB file in 4-character deltas.
  - `src/utils/json-parse.ts`: `previewToolArguments` parses a call past 2 KB again only after it has grown by a
    fifth, so `arguments` of a call still streaming may lag behind the text. A finished call is parsed whole, as before.
    `isCompleteJson` is new too.
  - The delta handlers of `anthropic.ts`, `openai-completions.ts`, `openai-responses-shared.ts`, `mistral.ts` and
    `amazon-bedrock.ts` use it. `test/preview-tool-arguments.test.ts` (new).
- **A tool call cut in the middle is not a finished one.** Its partial arguments still parse, so `write` could
  replace a file with half of it.
  - `openai-completions.ts`: a stream that ends without `finish_reason` and with incomplete call arguments fails.
    With complete ones it is accepted as before: some servers never send `finish_reason`.
  - `openai-responses-shared.ts`: `response.incomplete` (it was ignored) ends the reply with the stop reason `length`,
    or fails it when the reason is `content_filter`; a stream that ends without either event after a cut call, still
    open or closed, fails. `openai-codex-responses.ts` keeps the incomplete status when it renames the event, and reports
    `content_filter` as an API error, not a transport failure.
  - `src/utils/open-tool-calls.ts` (new): `closeOpenToolCalls` runs before `done` in the Responses, Anthropic and
    Bedrock providers. A call whose end event never came gets its arguments parsed in full, or fails the reply.
    `settleToolCallBuffers` replaces the scratch cleanup in the `catch` of every provider with streamed arguments: a
    failed or stopped reply keeps all the arguments that arrived.
  - A call cut by the limit gets no `toolcall_end` when its arguments are incomplete, unless the server closed the call
    itself before the reply ended (Responses, Anthropic, Bedrock).
  - `amazon-bedrock.ts`: a stream without `messageStop` fails.
  - `test/openai-cut-tool-calls.test.ts`, `test/open-tool-calls.test.ts` (new). The agent loop's part is in `packages/pi-agent-core/UPSTREAM.md`.

## Local changes (build wiring)

These build files differ:

- `package.json`
  - `main`, `types`, `exports` point at `./src/*.ts` instead of `./dist/*`: Bun imports the
    TypeScript sources directly and `tsc` type-checks them, so there is no build step.
  - `bin` removed: it pointed at `./dist/cli.js`, which does not exist without a build.
  - `scripts.typecheck` added (`tsc --noEmit -p tsconfig.json`), so `pnpm -r typecheck` covers it.
  - `scripts.test` runs vitest through `scripts/vitest-offline.sh` (no keys, empty HOME, no local
    LLMs); the upstream raw `vitest --run` moved to `scripts.test:live`.
  - `dependencies`: added `@smithy/node-http-handler` and `@smithy/types`. `src/providers/amazon-bedrock.ts`
    imports them, but upstream only gets them hoisted from the AWS SDK; pnpm does not hoist.
  - `devDependencies`: removed `canvas` (only used by `scripts/generate-test-image.ts`, native build);
    added `typescript` (same version as the daemon) and `tsx` (upstream root devDependency, needed by
    `test/lazy-module-load.test.ts` and the `generate-models` script).
- `tsconfig.base.json`: copy of the pi-mono root `tsconfig.base.json` at the same tag.
- `tsconfig.build.json`: `extends` points at `./tsconfig.base.json` instead of `../../tsconfig.base.json`.
- `tsconfig.json` (new): type-check config for `src/` and `test/`. It excludes
  `test/codex-websocket-cached-probe.ts` (imports `packages/coding-agent`, which is not vendored) and
  `test/openai-responses-copilot-provider.test.ts` (type error with `@types/node` newer than 22, the
  version upstream type-checks with; the test itself runs and passes in vitest).
- `LICENSE`, `UPSTREAM.md` (new).

Workspace-level wiring lives outside this folder: `pnpm-workspace.yaml` pins one `@types/node` for the
whole workspace (`overrides`), and `packages/pi-agent-core` and `packages/daemon` depend on this
package through `workspace:*`.

Known difference from the npm tarball 0.73.1: upstream runs `generate-models` (network) right before
publishing, so the published model catalog differs slightly from `src/models.generated.ts` committed
at the tag. This fork uses the committed file.

## Tests

`pnpm test:pi` from the repo root runs the `test` script of both pi packages (`pnpm -r test` and
`pnpm --filter @mariozechner/pi-ai test` do the same). That script is `scripts/vitest-offline.sh`:
vitest with an empty environment, an empty temporary HOME and `PI_NO_LOCAL_LLM=1`, so no API key from
the environment, no saved credential (`~/.pi/agent/auth.json`, cloud CLI configs) and no local model
server (Ollama, LM Studio, llama.cpp) reaches the tests: provider tests skip themselves and nothing is
refreshed or rewritten. Real API calls only with the explicit `pnpm --filter @mariozechner/pi-ai
test:live` (upstream behavior: your environment and HOME). `bun test` from the repo root runs only the
daemon suite (`bunfig.toml`); Bun cannot run these vitest suites.

## Checking the fork against upstream

```bash
git clone https://github.com/badlogic/pi-mono.git /tmp/pi-mono
git -C /tmp/pi-mono checkout v0.73.1
diff -r /tmp/pi-mono/packages/ai packages/pi-ai -x node_modules -x package.json -x 'tsconfig*.json' -x LICENSE -x UPSTREAM.md
```

The output should show only the source changes listed above (`Only in packages/pi-ai/...` for the new
files and the `anthropic.ts` hunks); anything else is a difference from the tag. Our own changes since
the import:
`git diff <import commit> -- packages/pi-ai`.

## Pulling upstream updates

Use a vendor branch, so git does a real three-way merge with the last pristine import as the base and
our local changes survive. The last pristine import is commit
`6d74b95c5dca9208002ea172bb1e7a3118375a21` (pi-mono `v0.73.1`); after each update, write the new
import commit here and in `packages/pi-agent-core/UPSTREAM.md`.

```bash
git clone https://github.com/badlogic/pi-mono.git /tmp/pi-mono    # NEW_TAG = the new release, e.g. v0.74.0
git switch -c vendor/pi-NEW_TAG 6d74b95c5dca9208002ea172bb1e7a3118375a21
for p in ai:pi-ai agent:pi-agent-core; do
  src=${p%%:*}; dst=packages/${p##*:}
  git rm -rq "$dst" && mkdir -p "$dst"
  git -C /tmp/pi-mono archive NEW_TAG "packages/$src" | tar -x --strip-components=2 -C "$dst"
  cp /tmp/pi-mono/LICENSE "$dst/LICENSE"
done
git add -A packages/pi-ai packages/pi-agent-core
git commit -m "Vendor pi-ai and pi-agent-core from pi-mono NEW_TAG, unmodified"
git switch -    # back to the working branch
git merge vendor/pi-NEW_TAG
```

The vendor commit contains only upstream files, so the merge keeps our build files and `UPSTREAM.md`.
Expect conflicts in `package.json` (upstream dependency bumps against our local changes listed
above): take upstream versions, keep the local changes. Then update `tsconfig.base.json` if the
pi-mono root one changed, update the tag, commit and dates above, and run `pnpm install`,
`pnpm -r typecheck`, `pnpm test:pi` and `bun test`. This workflow was dry-run against pi-mono
`main` on 2026-11-20: the merge conflicted only in the two `package.json` files.

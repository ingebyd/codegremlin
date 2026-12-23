# Upstream: @mariozechner/pi-agent-core

This package is a vendored fork of `packages/agent` from pi-mono. The package name stays
`@mariozechner/pi-agent-core` so imports in `packages/daemon` do not change. License: MIT, see
`LICENSE` (copied from the pi-mono repository root, Copyright (c) 2025 Mario Zechner; the copyright line of the code
taken from later Pi is added).

| | |
|---|---|
| Repository | https://github.com/badlogic/pi-mono |
| Path | `packages/agent` |
| Tag | `v0.73.1` (the tag of the npm release 0.73.1) |
| Commit | `781152fc24841dc54b22284514604048ebe5e2c9` ("Release v0.73.1") |
| Commit date | 2026-05-07 |
| Imported | 2026-11-20, unmodified, in the commit "Vendor pi-ai and pi-agent-core from pi-mono v0.73.1" |

## Local changes to the source

The source code (`src/`, `test/`, README, CHANGELOG) is byte-identical to the tag, except:

- **Tool calls of a reply cut by the output token limit do not run.** With stop reason `length` the arguments may
  be truncated and still parse, so `write` could replace a file with half of it. `src/agent-loop.ts`:
  `failToolCallsFromTruncatedMessage` answers every call of such a reply with an error that asks for the call again.
  Taken from Pi (https://github.com/earendil-works/pi, commit `351efc828`, #6285); the advice to split a long
  call is ours. Test in `test/agent-loop.test.ts`.

## Local changes (build wiring)

These build files differ:

- `package.json`
  - `main` and `types` point at `./src/index.ts` instead of `./dist/*`: Bun imports the TypeScript
    sources directly and `tsc` type-checks them, so there is no build step.
  - `dependencies["@mariozechner/pi-ai"]` is `workspace:*`, so it uses the vendored `packages/pi-ai`
    and never a second copy from npm.
  - `scripts.typecheck` added (`tsc --noEmit -p tsconfig.json`), so `pnpm -r typecheck` covers it.
  - `scripts.test` runs vitest through `scripts/vitest-offline.sh` (no keys, empty HOME, no local
    LLMs); the upstream raw `vitest --run` moved to `scripts.test:live`.
  - `devDependencies.typescript` is the daemon's version (`^7.0.2`, the native compiler upstream also
    builds with) instead of `^5.7.3`.
- `tsconfig.base.json`: copy of the pi-mono root `tsconfig.base.json` at the same tag.
- `tsconfig.build.json`: `extends` points at `./tsconfig.base.json` instead of `../../tsconfig.base.json`.
- `tsconfig.json` (new): type-check config for `src/` and `test/`.
- `LICENSE`, `UPSTREAM.md` (new).

Workspace-level wiring (`pnpm-workspace.yaml`, `@types/node` override) and the pi-ai side are
described in `packages/pi-ai/UPSTREAM.md`.

## Tests

`pnpm test:pi` from the repo root runs vitest here and in `packages/pi-ai` with no API keys, an
empty HOME and no local LLMs (see `packages/pi-ai/UPSTREAM.md`). All tests in this package use a faux provider and need
no network or API keys.

## Checking the fork against upstream

```bash
git clone https://github.com/badlogic/pi-mono.git /tmp/pi-mono
git -C /tmp/pi-mono checkout v0.73.1
diff -r /tmp/pi-mono/packages/agent packages/pi-agent-core -x node_modules -x package.json -x 'tsconfig*.json' -x LICENSE -x UPSTREAM.md
```

The output should show only the source changes listed above.

## Pulling upstream updates

Update together with `packages/pi-ai` (upstream releases both with the same version) through the
vendor branch described in `packages/pi-ai/UPSTREAM.md`; it handles both packages in one merge. The
last pristine import is commit `6d74b95c5dca9208002ea172bb1e7a3118375a21` (pi-mono `v0.73.1`).

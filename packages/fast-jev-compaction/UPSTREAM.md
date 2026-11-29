# Upstream: fast-jev-compaction (OpenRouter fork)

This package is a vendored copy of the library part of the OpenRouter fork of `fast-jev-compaction`.
License: MIT, see `LICENSE` (copied from the repository root as it is).

| | |
|---|---|
| Repository | https://github.com/ingebyd/fast-jev-compaction-openrouter |
| Commit | `fb4363abda8e6cf723abb1aa2c54761c5ae40e31` ("Raise Jev state and request budgets to 120k/150k") |
| Commit date | 2026-10-19 |
| Package version at that commit | 0.5.1 |
| Imported | 2026-11-25 (COMPACT-058), source unmodified |

Why the fork and not the npm package: `fast-jev-compaction` on npm is the original
(tamaratran/fast-jev-compaction), which sends the conversation to TypeSafe's API
(`https://api.typesafe.ai/v1/systemone`), and TypeSafe collects request data by default. The fork calls the
same Jev model through OpenRouter's Decisions endpoint (`https://openrouter.ai/api/alpha/decisions`) with the
fixed provider block `{ zdr: true, data_collection: "deny" }` on every request (`PRIVACY_PROVIDER` in
`src/request.ts`). The daemon never installs the npm package; this folder is the only copy.

## What was taken

- `src/` (all files), byte-identical to the commit.
- `tests/fast-jev-compaction.test.ts`, byte-identical (unit tests with a fake Jev, no network).
- `LICENSE`, `README.md`, byte-identical. The README still describes the Claude Code plugin and the demo,
  which are not here.

## What was left out

- The Claude Code plugin: `hooks/` (`fast-jev.ts`, `hooks.json`, README), `.claude-plugin/`,
  `types/claude-code.d.ts`, `tsconfig.hooks.json` and `tests/hook.test.ts` (tests of the hook).
- The demos: `examples/demo.ts` (live network check with a real key) and `demo/JevDemo` (SwiftUI app).
- `package-lock.json` (npm; the workspace uses pnpm) and `.gitignore` (the repo root one covers it).

## Local changes (build wiring)

No source change. These files differ from upstream:

- `package.json`
  - `name` is `@code-gremlin/fast-jev-compaction` instead of `fast-jev-compaction`, so nothing can resolve
    to the npm original (TypeSafe) by name; `private: true`.
  - `main`, `types`, `exports` point at `./src/index.ts` instead of `./dist/*`: Bun imports the TypeScript
    sources directly and `tsc` type-checks them, so there is no build step (as with `packages/pi-ai`).
  - `files`, `engines` removed; `scripts` are only `typecheck` (`tsc --noEmit`, so `pnpm -r typecheck`
    covers it) and `test` (vitest through `../../scripts/vitest-offline.sh`: empty environment and HOME, so no
    `OPENROUTER_API_KEY` from the shell reaches the tests). Upstream `build`, `demo`, `typecheck:hooks`,
    `validate:plugin` removed with the files they used.
  - `devDependencies`: `@types/node`, `typescript`, `vitest` at the workspace's versions (upstream:
    `@types/node` 22, `typescript` 5, `vitest` 2, `tsx`).
- `tsconfig.json`: type-check only (`noEmit`) of `src/` and `tests/`; upstream builds `src/` to `dist/`.
- `UPSTREAM.md` (new).

Workspace wiring outside this folder: the root `pnpm test` runs this package's tests with the daemon and
client suites; `packages/daemon` depends on it through `workspace:*`
(`packages/daemon/src/compaction/jev.ts` is the adapter to the session's messages).

## Tests

`pnpm test` from the repo root, or `pnpm --filter @code-gremlin/fast-jev-compaction test`. `bun test` from the
root runs only the daemon suite (`bunfig.toml`).

## Checking against upstream

```bash
git clone https://github.com/ingebyd/fast-jev-compaction-openrouter.git /tmp/fjc
git -C /tmp/fjc checkout fb4363abda8e6cf723abb1aa2c54761c5ae40e31
diff -r /tmp/fjc/src packages/fast-jev-compaction/src
diff /tmp/fjc/tests/fast-jev-compaction.test.ts packages/fast-jev-compaction/tests/fast-jev-compaction.test.ts
diff /tmp/fjc/LICENSE packages/fast-jev-compaction/LICENSE
diff /tmp/fjc/README.md packages/fast-jev-compaction/README.md
```

All four should print nothing. To take a newer upstream commit: copy `src/` and the test file over, update
the commit and date above, then run `pnpm install`, `pnpm -r typecheck`, `pnpm test` and `bun test`
(`packages/daemon/src/compaction/jev.test.ts` covers the adapter).

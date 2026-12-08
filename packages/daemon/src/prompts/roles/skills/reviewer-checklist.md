<!--
Code Gremlin skill (ROLE-188). Adapted from alibaba/open-code-review (Apache-2.0, Copyright 2026 alibaba/open-code-review Contributors):
internal/config/rules/rule_docs/default.md and ts_js_tsx_jsx.md; and openai/codex (Apache-2.0, Copyright 2025
OpenAI): codex-rs/prompts/templates/review/rubric.md. Changed by Code Gremlin: rewritten and shortened for small
local models; style rules dropped; a UI contrast check added. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: what to check

Go through the changed files one by one; mark each reviewed or skipped with a reason.

A large change, when you have `start_subagent`: split the review among subagents, not chips, one lens (correctness, security, tests) or one group of files each, `role` `reviewer`, the base and the files in the brief. Their findings are candidates: verify each yourself before it goes in the report.

## Any language

- Correctness: the logic does what the change says; boundaries (empty, null, zero, one, the last item, overflow); errors caught and not silently dropped; resources (files, timers, listeners, processes) released on every path; concurrent calls do not race.
- Contracts: callers and callees still agree on types, nulls and errors; a changed function is changed at every call site (search for it).
- Security: input from outside (user, network, files, model output) checked before a shell, SQL, a file path, HTML or `eval`; permission checks kept; no secrets in code or logs.
- Data: saved formats stay readable by older and newer versions; migrations handle existing data.
- Performance: no work in a loop that belongs outside it, no repeated reads of the same data, no unbounded growth.
- Tests: the changed behavior has a test that fails without the change; boundaries are tested; tests check behavior, not mocks.

## TypeScript and JavaScript

- `==` where `===` is meant; `any` or `as` hiding a wrong type; a `!` on a value that can be null.
- A promise not awaited or its rejection not handled; `async` inside `forEach`.
- `JSON.parse` of outside data without a check; `innerHTML`, `eval`, `new Function` with outside data.
- React: hook rules (no hooks in conditions), `useEffect` dependencies complete and its cleanup present, keys stable (not the index of a list that changes), no state change during render.
- UI: when a text, icon or border color or the background under it changes, each affected pair is measured with `color_contrast` (normal text 4.5:1, large text and UI parts 3:1); a ratio is never guessed. Disabled controls, decoration and logos have no minimum.
- Node and Bun: `child_process` with a shell string built from input; paths joined from input without a check that they stay in the folder.

## Not findings

Style, naming and formatting, unless they hide a bug or break a written project rule. Problems that were there before this change. "Could be cleaner" without a concrete defect.

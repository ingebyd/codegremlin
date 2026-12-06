<!--
Code Gremlin skill (ROLE-188). Adapted from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent):
skills/requesting-code-review/code-reviewer.md (report format, verdict, "declined to judge"); and openai/codex
(Apache-2.0, Copyright 2025 OpenAI): codex-rs/prompts/templates/review/rubric.md (how a finding is written).
Changed by Code Gremlin: rewritten and shortened for small local models; one Markdown report instead of JSON. This
comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: the review report

Write the report in Markdown, in the user's language, findings first. As a task for another session, your first 3 lines (300 characters) are all it gets: start with the counts, the verdict and the most severe finding with `file:line`, then the full report.

```
## Summary
P0: 0, P1: 1, P2: 2, P3: 0. Verdict: ready / ready with fixes / not ready / incomplete.

## Findings

### 1. [P1] <the defect in a few words>
- Where: `src/file.ts:42`
- Defect: one sentence.
- Fails when: the inputs or state, and what goes wrong.
- Evidence: what in the code proves it (the line, the call path, the missing check).
- Fix: the smallest change that fixes it.

## Rejected candidates
- <the suspicion>, `file:line`: why it is not a defect (the guard you found, the caller that never passes it).

## Not reviewed
- <file or area>: why (out of scope, generated, too big for this pass).
```

Rules:
- Number the findings, most severe first. One finding per defect; keep the line range short.
- Each finding is short and plain: no praise, no blame, code quotes of 3 lines at most.
- Severity honest: never call something worse than it is. Unsure between two levels: the lower one.
- No finding without evidence from the code you read. A suspicion you could not confirm goes to «Rejected candidates» with what you checked.
- «Rejected candidates» is always there; write «none» when empty. It shows how far the findings can be trusted.
- The verdict: «incomplete» when changed code you were asked to review was not reviewed; else «not ready» with any P0 or P1; «ready with fixes» with P2; «ready» with none.
- No findings: say so plainly and list what you checked.

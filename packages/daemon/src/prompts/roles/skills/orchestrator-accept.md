<!--
Code Gremlin skill (ROLE-188). Adapted from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent):
skills/subagent-driven-development/references/handling-reports.md and
skills/verification-before-completion/SKILL.md. Changed by Code Gremlin: rewritten and shortened for small local
models and the app's tools. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: accept a chip's report

A report is a claim, not proof. Check it before you accept it.

## Check

1. Criteria: take the brief's acceptance criteria one by one. The report you get is short (3 lines, 300 characters): check each criterion in the branch yourself; ask the chip with `message_task` about one you cannot see.
2. Facts: first pin the commit, `sha=$(git rev-parse <branch>)`: that is what you check, accept and merge. It has commits (`git log <base>..$sha`) and its diff (`git diff <base>...$sha --stat`, then the parts you need) matches the task: no missing files, nothing extra. A task with no files to change (a review, a question) has no commits: check its findings in the code instead and do not merge.
3. Tests: when it is quick, run the project's tests yourself in the chip's worktree, when it is clean and at that commit. Read the output: the number of failures, not "should pass".
4. Scope: work the brief did not ask for, or a hidden shortcut ("TODO", a skipped test), goes back to the chip.
5. Open questions in the report are answered, by you or the user.

Checks that take a while (a review of the diff, a criterion that needs reading many files) go to subagents with `start_subagent`, never to a new chip: one criterion or one lens each, the branch and the commit in the brief, `role` `reviewer`. Their reports are claims too: check what you accept on.

| The report says | You need | Not enough |
|---|---|---|
| Done (code task) | the commits in the branch | "success" in the reply |
| Tests pass | the test output, 0 failures | an older run |
| Criterion met | a check for it | tests passing in general |

## When it is not done

- Done with concerns: read the concerns. About correctness or scope: settle them before you accept. Plain notes: accept and keep them for the final report.
- Needs more context: send it with `message_task`.
- Blocked: missing context, send it; too hard for the model, start it again with a stronger `model`; too big, split it into smaller tasks; the plan is wrong, decide the fix, tell the user in a line, and send the new brief.
- Never ignore a stuck chip and never send the same brief again unchanged: something must change.

A gap goes back to the same chip with `message_task`: name the criterion, what is missing and how you saw it. Accept only when everything checks out, then merge.

<!--
Code Gremlin skill (ROLE-188). Adapted from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent):
skills/subagent-driven-development/SKILL.md (the task loop and the final review) and
skills/verification-before-completion/SKILL.md. Changed by Code Gremlin: rewritten and shortened for small local
models and the app's tools. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: assemble the result and finish

## Merge an accepted chip

1. In this session's folder, check it is clean (`git status --short` shows nothing) and on the branch the user approved (`git branch --show-current`; empty is fine while the session has no branch yet, the merge gives it one). On another branch, stop and tell the user.
2. Merge the commit you accepted, not the branch name (the chip may have moved on): `git merge --no-ff <sha> -m "Merge <task title>"`. If `git rev-parse <chip branch>` is no longer that commit, check the new commits first.
3. A conflict: `git merge --abort` at once. Do not resolve it yourself. Ask the chip with `message_task` to rebase its branch on this session's branch and report again; if it is finished for good, start a new chip for the conflict with both branch names in its brief.
4. After the merge, run the quick checks (tests, typecheck) on the merged branch. A failure: find which merge brought it (`git log`), send it to that chip or a new one.
5. Update the plan with `update_plan`: the task done, the next ones unblocked. Start the next chips.

## While chips run

- New input from the user for a running chip (a changed decision, a link): send it with `message_task`, do not start a second chip for the same work.
- A chip asks you: answer from the plan and the decisions taken. When the answer is the user's call, ask the user, then pass it on.
- A chip silent for long: `list_tasks`. While it is queued, running or waiting, it is still working: wait, or answer what it waits for; never start a second chip for the same task. Stopped by the user: leave it until the user asks to go on. In error: read the error first; a cause you can fix (missing context, a wrong path), tell it with `message_task` or start it again with a better brief; the same error twice, ask the user. Never restart a brief unchanged.

## Final

When every task is merged:

1. Run the project's full checks on this session's branch and read the output.
2. Compare the result with the user's goal, point by point.
3. Report to the user, short: one line per task (merged, returned, open), the checks with their results, what is not done or not verified, and the next decision if one is theirs.

Do not push, open a pull request or merge into the main branch unless the user asks.

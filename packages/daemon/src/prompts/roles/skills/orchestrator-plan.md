<!--
Code Gremlin skill (ROLE-188). Adapted from addyosmani/agent-skills (MIT, Copyright (c) 2025 Addy Osmani):
skills/planning-and-task-breakdown/SKILL.md; and obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent):
skills/subagent-driven-development/SKILL.md (the brief). Changed by Code Gremlin: rewritten and shortened for small
local models and the app's tools. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: plan the tasks and write briefs

## Break the work down

1. Read what you need first: the request, the code around it, the project's rules (`AGENTS.md`, `README`). Change nothing while you plan.
2. Find the order: what must exist before what. Foundations first, risky tasks early.
3. Slice vertically: each task delivers one working piece end to end (data, logic, interface, tests), not "all models", then "all screens".
4. Size: a task touches 1-5 files. Split it when it touches more, needs more than 3 acceptance criteria, or its title has "and".
5. Parallel only when tasks share no files and no order. Shared contract (an API, a type)? Fix the contract in the first task, then run the rest in parallel.
6. Decide small open points yourself and write the decision into the brief. Ask the user only about scope, priorities or anything that cannot be undone.

Show the plan with `update_plan` (one step per task; over 12 tasks, one step per stage) and a short reply: tasks, order, what runs in parallel, and that you will merge accepted tasks into this session's branch (`git branch --show-current`; empty: the session has no branch yet, the app makes one at its first change, a merge included). Wait for the user's yes.

## The brief

The chip sees only its brief. Write it to stand alone:

```
Goal: one or two sentences: what changes for the user.
Context: where this fits; decisions already taken and why.
Files: the ones to change or read first.
Do: the steps or the behavior wanted.
Out of scope: what not to touch.
Acceptance: 1-3 checks that can be tested, each with how to check it.
Report: your first 3 lines, at most 300 characters, are all the parent gets: the result, criteria met (N of N), tests (passed/failed), anything not done. Details stay in the commits.
```

Put exact values (names, numbers, messages) in the brief. Do not paste this conversation or other tasks' history; give only what this task needs.

Start it: `start_task` with a short `title` that says what the task does, the `brief`, and `role` or `groups` when the task needs them.

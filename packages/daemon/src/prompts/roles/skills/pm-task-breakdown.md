<!--
Code Gremlin skill (ROLE-189). Adapted from addyosmani/agent-skills (MIT, Copyright (c) 2025 Addy Osmani):
skills/planning-and-task-breakdown/SKILL.md (vertical slices, task sizes, when to split, checkpoints); and
obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent): skills/writing-plans/SKILL.md (exact files and interfaces,
the plan's self-check). Changed by Code Gremlin: rewritten and shortened for small local models and the app's tools;
tasks in the shape of mdtask files. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: break the work into tasks

Turn the approved spec into tasks. One task is done by one agent in one session (a chip) and is checked on its own.

1. Slice vertically: each task delivers a working piece end to end (data, logic and screen of one story), not "all the models", then "all the screens".
2. Size each task:
   - XS: 1 file. S: 1-2 files. M: 3-5 files. These fit one agent.
   - L: 5-8 files, or XL: more. Split it.
   Also split a task when its acceptance needs more than 3 points, when it touches two unrelated parts, or when its title has "and".
3. Order by dependencies: what others need comes first. Mark tasks that can run in parallel (they touch different files). After every 2-3 tasks add a checkpoint: what must work at that point.
4. Write each task so an agent who has not seen this conversation can do it:

```markdown
- [ ] LOGIN-001 <Short title: a verb and a result>		@blocked_by:LOGIN-000
      What to do: <what to build, the exact files to create or change>
      Interfaces: <names, signatures or formats other tasks rely on; "-" if none>
      Out of scope: <what this task must not do>
      Acceptance: <1-3 checkable points: a test, a command, what the user sees>
```

The ID is a short prefix for the topic, a dash and a number (`LOGIN-001`). The number is unique in the whole project, whatever the prefix: take the next unused one, do not restart at 001. Dependencies go on the task line as `@blocked_by:<ID>`, one token per dependency (`@blocked_by:LOGIN-001 @blocked_by:LOGIN-002`); leave it out when there are none.

5. Save the plan as a Markdown file in the project: the project's plan file if it has one (keep its format and its ID prefix), else `docs/plan/<topic>.md`, next to the spec. Put the goal, the tasks and the checkpoints there; open questions and risks at the end.
6. Check the plan before you hand it over:
   - Every requirement of the spec has a task. List any that has none.
   - The same thing has the same name in every task.
   - No task is larger than M. No task says only "implement the feature".
   - The plan is not longer than needed: signatures and checks, not code.

Then tell the user the file, the number of tasks, which can run in parallel, and what is still open.

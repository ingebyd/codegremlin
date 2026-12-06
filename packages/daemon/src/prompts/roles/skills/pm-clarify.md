<!--
Code Gremlin skill (ROLE-189). Adapted from github/spec-kit (MIT, Copyright GitHub, Inc.):
templates/commands/clarify.md (the gap list, at most 5 questions one at a time, a recommended answer to each); and
addyosmani/agent-skills (MIT, Copyright (c) 2025 Addy Osmani): skills/interview-me/SKILL.md (a question with your
guess, the restate to confirm). Changed by Code Gremlin: rewritten and shortened for small local models and the app's
tools. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: clarify

Ask before you plan, but only about what changes the plan.

1. Read the request and what the project already says. Look for gaps in this list:
   - Goal and scope: who it is for, what success looks like, what is out of scope.
   - Data: what things exist, their fields, how they change state.
   - Flow: the main steps of the user; empty, loading and error states.
   - Quality: speed, limits, security, privacy.
   - Outside parts: services, files, formats it depends on.
   - Edge cases: wrong input, failures, two users at once.
   - Words: vague terms like "fast" or "simple" without a number.
2. Keep only the gaps whose answer changes the requirements, the tasks or the tests. Skip style questions and anything you can find in the project yourself.
3. Order them by impact. Ask at most 5 questions in the whole session.
4. Ask one question at a time and wait for the answer. With `ask_user`: 2-4 short options and `recommended` set to your pick. In a background task you have `ask_parent` instead: ask it there, with your recommended answer in the question. With neither tool, write:
   `Question: <a full question ending with ?>`
   `Why it matters: <one sentence>`
   `Recommended: <your answer> - <one sentence why>`
   and say the user can reply "yes" to take the recommendation.
5. A "yes" takes your recommendation. A vague answer ("sounds good", "whatever") is not a yes: ask once more in other words. That counts as the same question, but with `ask_parent` every call counts: it allows 5 per turn. When they are used up, put the open points and your restate in your final answer instead.
6. Stop when the important gaps are closed, when the user says "done" or "enough", or after 5 questions. Never list the next questions in advance.
7. Then restate what you understood in 5-8 short lines and ask the user to confirm it. Points still open go into the spec as `[NEEDS CLARIFICATION: ...]` or as assumptions.

If nothing important is unclear, say so and go on to the spec.

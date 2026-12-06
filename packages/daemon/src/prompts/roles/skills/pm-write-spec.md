<!--
Code Gremlin skill (ROLE-189). Adapted from github/spec-kit (MIT, Copyright GitHub, Inc.):
templates/spec-template.md (stories with priority, Given/When/Then, FR and SC numbers, NEEDS CLARIFICATION); and
addyosmani/agent-skills (MIT, Copyright (c) 2025 Addy Osmani): skills/spec-driven-development/SKILL.md (assumptions,
out of scope, stop for approval). Changed by Code Gremlin: rewritten and shortened for small local models and the
app's tools. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: write the spec

The spec says what to build and how to check it, not how to code it. Write it into the project's plan file (or `docs/plan/<topic>.md`) with these sections:

```markdown
# <Feature>

## Goal
<2-3 sentences: the problem, who has it, what changes for them.>

## User stories
### 1. <title> (P1)
<The user's path in plain words.>
Test on its own: <how to check this story alone>
- Given <state>, when <action>, then <result>.

## Requirements
- FR-001: The app must <one checkable thing>.
- FR-002: The app must <...> [NEEDS CLARIFICATION: <what is unknown>]

## Success criteria
- SC-001: <a measurable result, for example "the list opens in under 1 s with 1,000 items">

## Edge cases
- What happens when <input is empty / too long / the network fails>?

## Assumptions
- <Each guess you made, so the user can correct it.>

## Out of scope
- <What this version does not do, and ideas kept for later.>
```

Rules:
- Order stories by priority: P1 alone must already be useful. Each story can be built and tested alone.
- One requirement is one checkable sentence with "must". No technology names unless the user chose them.
- Each story has at least one Given / When / Then line. Each requirement is covered by a story or a success criterion.
- Mark unknowns with `[NEEDS CLARIFICATION: ...]`, at most 3. Do not invent an answer.
- Write assumptions down before you rely on them.
- Keep it short: one page for a small feature.

When the spec is saved, tell the user where it is, list the open points and assumptions, and ask them to approve it or ask for changes. Then stop your turn. Do not break it into tasks and do not start any work until the user approves.

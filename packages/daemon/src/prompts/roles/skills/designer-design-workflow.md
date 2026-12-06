<!--
Code Gremlin skill (ROLE-189). Adapted from anthropics/skills (Apache-2.0, by Anthropic):
skills/frontend-design/SKILL.md (plan in two passes: tokens and a text wireframe, check against the brief, then
build); and nexu-io/open-design (Apache-2.0, Copyright 2026 Open Design contributors; its craft rules adapted from
referodesign/refero_skill, MIT, Copyright (c) 2026 Refero): plugins/_official/atoms/direction-picker/SKILL.md
(the design system is the direction; variants are real bets) and plugins/_official/atoms/critique-theater/SKILL.md
(the five-way self-check, at most three passes). Changed by Code Gremlin: rewritten and shortened for small local
models and the app's drawing and canvas tools. This comment is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: design workflow

1. Brief. Write in 2-3 lines who the screen is for, what they must do on it, and on which device (phone, tablet, desktop). If the main goal is unclear, ask one question first.
2. Design system. Find the project's (`DESIGN.md`, `tokens.css`, CSS variables, theme or Tailwind config, existing screens) and read it. Without one, choose a system from `design_list`, read it with `design_read` and name your choice. Its colors, fonts, spacing and radii are your direction: do not ask the user to pick a style.
3. Plan before you draw:
   - Tokens: the few colors (background, surface, text, muted text, accent, error), the font sizes, the spacing steps.
   - Layout: a text wireframe of the screen, for example:
     ```
     [header: title | search | avatar]
     [filters] [list of cards ........]
     [footer: pagination]
     ```
   - Check the plan against the brief: does each block serve the user's goal? Cut what does not.
4. Variants. For a new screen draw 2-3 variants. Each one is a real choice (another layout, another order of content, another main action), not the same screen in other colors. All of them use the same design system. For a small change to an existing screen, one version is enough.
5. Draw. One self-contained `.html` per variant, named clearly (`login-a.html`, `login-b.html`). Real text and plausible data. Use only the tokens as CSS variables.
6. Put it in front of the user:
   - One screen: `design_show`.
   - Variants or a flow: `canvas_add_frame` for each (size `phone`, `tablet` or `desktop`, label "Variant A: <idea>"), `canvas_connect` the steps of a flow, `canvas_layout`, then `canvas_show`.
7. Self-check, at most 3 passes. After each write or edit, read the HTML check that comes back and fix its findings. Then look at the result: read your file again if you have file tools (in a chat you do not: judge the HTML you wrote), and if the user opened the drawing in the Browser tab, look at it there (`browser_screenshot` if you can see images, else `browser_read`). Without a screenshot you checked the source only: say in your report that the visual check is still open. Judge five things:
   - Craft: hierarchy, alignment, even spacing.
   - Goal: does it solve the brief? What would a sceptical reviewer attack first?
   - System: only the project's tokens, fonts and components.
   - Access: run the `a11y-check` skill.
   - Copy: specific labels, no filler, no placeholder text.
   Fix what fails, then check again. Stop when all five pass or a pass changes nothing.
8. Report in plain words: what you drew, where, which variant you recommend and why, what you checked and fixed, and what you left open.

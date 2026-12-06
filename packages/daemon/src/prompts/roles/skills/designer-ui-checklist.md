<!--
Code Gremlin skill (ROLE-189). Adapted from vercel-labs/web-interface-guidelines (MIT, Copyright (c) 2025 Vercel
Labs): command.md (the rules and the output format). Changed by Code Gremlin: shortened for small local models; rules
for React, hydration, framework APIs and performance dropped; written for drawings and UI code. This comment is not
sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: UI checklist

Check a drawing or UI code against these rules. Report each problem as `file:line - problem`, grouped by file; a file with no problem gets `file - pass`. Then fix what you can.

Semantics and labels:
- `<button>` for actions, `<a>` for navigation. No clickable `<div>` or `<span>`.
- Every input has a visible `<label>`; icon-only buttons have `aria-label`; decorative icons have `aria-hidden="true"`.
- Images have `alt` (`alt=""` if decorative) and a `width` and `height`.
- Headings go in order (`h1`, then `h2`...), one `h1` per page.

Focus and interaction:
- Every interactive element shows a visible focus ring (`:focus-visible`). Never `outline: none` without a replacement.
- Buttons and links have hover, active and focus states, each more visible than the rest state.
- Destructive actions ask for confirmation or offer undo.
- Dragging also has a single click or tap way (for example "Move up" and "Move down" buttons), and a keyboard way.

Forms:
- Correct `type` (`email`, `tel`, `url`, `number`) and `autocomplete`.
- Errors appear next to the field and say how to fix it.
- Placeholders show an example and end with `…`.
- Never block paste. The submit button stays enabled until the request starts, then shows progress.

Content:
- Long text does not break the layout: truncate, clamp or wrap. Empty lists and missing values have a designed state.
- Number columns use `font-variant-numeric: tabular-nums`.
- `…` not `...`; loading text ends with `…` ("Saving…").
- Button labels are specific ("Save changes", not "OK"). Active voice. Errors give the next step.
- Dates and numbers are shown in the user's format.

Motion:
- Respect `prefers-reduced-motion`.
- Animate only `transform` and `opacity`. Never `transition: all`.

Layout and theme:
- No horizontal scroll at the target width. Full-bleed layouts respect safe areas (`env(safe-area-inset-*)`).
- A dark page sets `color-scheme: dark`.
- Zoom is never disabled (`user-scalable=no`, `maximum-scale=1`).

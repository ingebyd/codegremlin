<!--
Code Gremlin skill (ROLE-189). Adapted from addyosmani/agent-skills (MIT, Copyright (c) 2025 Addy Osmani):
references/accessibility-checklist.md (the checks and WCAG 2.2 AA thresholds); and nexu-io/open-design (Apache-2.0,
Copyright 2026 Open Design contributors; its craft rules adapted from referodesign/refero_skill, MIT, Copyright (c) 2026
Refero): craft/accessibility-baseline.md (thresholds, focus) and craft/state-coverage.md (the screen states).
Changed by Code Gremlin: rewritten and shortened for small local models; contrast measured with the `color_contrast` tool. This comment
is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: accessibility check

Check every screen against WCAG 2.2 AA. Report what passes, what fails and what you fixed. Only a broken WCAG rule is a failure; a point marked "recommended" below is advice, and it never overrides the project's design system.

Contrast (thresholds are inclusive; never round a failing value up):
- Normal text: at least 4.5:1 against its background.
- Large text (24 px and up, or 18.5 px bold and up): at least 3:1.
- Icons, input borders, other UI parts: at least 3:1.
- Focus ring against what is around it: at least 3:1.
- Measure every pair with `color_contrast` (text or UI color, then its background; a translucent color is laid over the background) and report its ratio and verdict: "muted text #6b7280 on #ffffff: 4.83:1, AA pass". Never estimate a ratio. A threshold applies only where WCAG asks for it: disabled controls, pure decoration and logos have no contrast minimum, so a low ratio there is not a failure. If a pair that must pass fails, choose a passing pair from the design system (darker text or a lighter background), measure it again and say so.
- Color is never the only signal: errors and states also have text or an icon.

Size:
- Click and touch targets at least 24 x 24 CSS px (AA). A smaller target still passes when a 24 px circle centered on it overlaps no other target and no other such circle, or when it is a link inside a sentence. 44 x 44 is recommended for touch screens (AAA).
- Text can grow to 200% without breaking the layout. Body text of at least 14 px is recommended.

Focus and keyboard:
- Everything can be done with the keyboard, in the visual order, using each control's usual keys (Tab between controls, arrows inside a radio group or menu, Enter or Space to act, Escape to close).
- Focus is always visible and never removed (AA). A ring of 2 px or more around the element is recommended.
- A modal dialog keeps focus inside while open and gives it back on close; from a non-modal panel, focus can move back to the page. No keyboard trap.

Screen readers:
- `<html lang>`, a page `<title>`, one `h1`, headings in order.
- Inputs have labels; icon buttons have `aria-label`; images have `alt`.
- Status changes are announced: `role="status"` for quiet news (saved, loading), `role="alert"` for errors.

Screen states. Every screen with data shows each state that can happen:

| State | When | Must show |
|---|---|---|
| Loading | data is on its way | a skeleton or a spinner with a label |
| Empty | nothing yet, or no results | a headline, one plain sentence, the main action |
| Error | loading or saving failed | the cause in plain words, a retry, the user's input kept |
| Filled | the normal case | the design itself |
| Edge | very long text, missing optional data, many items | a layout that does not break |

Draw the missing states (as extra frames on the canvas or sections of the page), then report.

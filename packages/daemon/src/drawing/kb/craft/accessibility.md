# Accessibility rules

> Contrast, touch targets, focus, labels, keyboard, semantic HTML, text for charts.
> Adapted from open-design craft/accessibility-baseline.md (Apache-2.0); trimmed.

## Contrast (WCAG 2.2 AA)

| Pair | Minimum |
|---|---|
| Normal text | 4.5:1 |
| Large text (18 pt regular = 24 px, or 14 pt bold = 18.5 px) | 3:1 |
| UI parts and graphics | 3:1 |
| Focus indicator against its surroundings | 3:1 |

18 px regular is not large text: it needs 4.5:1.

## Targets and focus

- Click and touch targets at least 24x24 px (44x44 px is better).
- Never `outline: none` without a visible replacement; style `:focus-visible`.

## Structure

- `<html lang="...">` always.
- Landmarks: `<header>`, `<nav>`, `<main>`, `<aside>`, `<footer>` instead of plain `<div>`s.
- One `<h1>`, no skipped heading levels; the visual size is set by CSS, not by the level.
- Native elements first: `<button>` for actions, `<a href>` for navigation; never `<div role="button">` or an `<a>` without `href`.
- No positive `tabindex`; fix the DOM order instead.
- ARIA only when no native element fits; never invent ARIA.

## Forms

- Every input has a `<label for>`; a placeholder is not a label.
- Hints and errors are linked with `aria-describedby`; the error has `role="alert"` and the input `aria-invalid="true"`.

## Images and charts

- `alt` text for content images, `alt=""` for decorative ones, `aria-label` on icon-only buttons.
- Every chart or SVG with data has a text alternative: `<title>` and `<desc>` in the SVG, or a caption or table next to it.

## Motion

- Respect `prefers-reduced-motion`. Nothing flashes more than 3 times per second.

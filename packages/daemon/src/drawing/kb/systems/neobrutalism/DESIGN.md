# Design System Inspired by Neobrutalism
> Category: Bold & Expressive
> Modern take on brutalism with bold borders, vivid accent colors, and raw, high-contrast layouts on warm surfaces.
> Trimmed from open-design design-systems/neobrutalism/DESIGN.md (Apache-2.0).

## Visual Theme & Atmosphere
Modern take on brutalism with bold borders, vivid accent colors, and raw, high-contrast layouts on warm surfaces.

## Color
- **Primary:** `#FDC800` - Token from style foundations.
- **Secondary:** `#432DD7` - Token from style foundations.
- **Success:** `#16A34A` - Token from style foundations.
- **Warning:** `#D97706` - Token from style foundations.
- **Danger:** `#DC2626` - Token from style foundations.
- **Surface:** `#FBFBF9` - Token from style foundations.
- **Text:** `#1C293C` - Token from style foundations.
- **Neutral:** `#FBFBF9` - Derived from the surface token for official format compatibility.

- Favor Primary (#FDC800) for CTA emphasis.
- Use Surface (#FBFBF9) for large backgrounds and cards.
- Keep body copy on Text (#1C293C) for legibility.

## Typography
- **Scale:** 13/15/17/21/27/35
- **Families:** primary=Inter, display=Inter, mono=JetBrains Mono
- **Weights:** 100, 200, 300, 400, 500, 600, 700, 800, 900
- Headings should carry the style personality; body text should optimize scanability and contrast.

## Spacing & Grid
- **Spacing scale:** 4/8/12/16/24/32
- Keep vertical rhythm consistent across sections and components.
- Align columns and modules to a predictable grid; avoid ad-hoc offsets.

## Anti-patterns
- Do not introduce off-palette colors when an existing token can solve the problem.
- Do not flatten hierarchy by using the same type size/weight for all text.
- Do not add decorative effects that reduce readability or accessibility.
- Do not mix unrelated visual metaphors in the same interface.

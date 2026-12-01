# Design System Inspired by Editorial
> Category: Creative & Artistic
> Magazine-inspired editorial layout with refined serif typography, structured grids, and elegant reading experiences.
> Trimmed from open-design design-systems/editorial/DESIGN.md (Apache-2.0).

## Visual Theme & Atmosphere
Magazine-inspired editorial layout with refined serif typography, structured grids, and elegant reading experiences.

## Color
- **Primary:** `#111111` - Token from style foundations.
- **Secondary:** `#F1F1F1` - Token from style foundations.
- **Success:** `#16A34A` - Token from style foundations.
- **Warning:** `#D97706` - Token from style foundations.
- **Danger:** `#DC2626` - Token from style foundations.
- **Surface:** `#FFFFFF` - Token from style foundations.
- **Text:** `#111827` - Token from style foundations.
- **Neutral:** `#FFFFFF` - Derived from the surface token for official format compatibility.

- Favor Primary (#111111) for CTA emphasis.
- Use Surface (#FFFFFF) for large backgrounds and cards.
- Keep body copy on Text (#111827) for legibility.

## Typography
- **Scale:** 14/16/18/24/32/40
- **Families:** primary=Gelasio, display=Gelasio, mono=Ubuntu Mono
- **Weights:** 100, 200, 300, 400, 500, 600, 700, 800, 900
- Headings should carry the style personality; body text should optimize scanability and contrast.

## Spacing & Grid
- **Spacing scale:** 8pt baseline grid
- Keep vertical rhythm consistent across sections and components.
- Align columns and modules to a predictable grid; avoid ad-hoc offsets.

## Anti-patterns
- Do not introduce off-palette colors when an existing token can solve the problem.
- Do not flatten hierarchy by using the same type size/weight for all text.
- Do not add decorative effects that reduce readability or accessibility.
- Do not mix unrelated visual metaphors in the same interface.

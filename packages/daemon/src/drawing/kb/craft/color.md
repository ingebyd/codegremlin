# Color rules

> How to use a palette: one accent, contrast minimums, dark themes, no AI-default indigo.
> Adapted from open-design craft/color.md (Apache-2.0), itself adapted from refero_skill (MIT); trimmed.

The design system gives the tokens (`--bg`, `--surface`, `--fg`, `--muted`, `--border`, `--accent`); these rules say how to use them.

## Palette structure

| Layer | Share of pixels | Tokens |
|---|---|---|
| Neutrals | 70-90% | `--bg`, `--surface`, `--fg`, `--muted`, `--border` |
| Accent (one) | 5-10% | `--accent` only; never invent a second accent |
| Semantic | 0-5% | `--success`, `--warn`, `--danger` |
| Effect | <1% | gradients, glows; rarely justified |

## Accent discipline

- At most 2 visible uses of `--accent` per screen (for example one eyebrow + one primary button).
- Links and focus rings count as accent uses.

## Contrast minimums

| Pair | Minimum |
|---|---|
| Body text (16 px and less) on its background | 4.5:1 |
| Large text (24 px, or 18.5 px bold) | 3:1 |
| UI parts against adjacent surfaces | 3:1 |

If the brand color is too light for text, use a darker shade for text and keep the bright one for fills.

## Dark themes

Avoid pure black and pure white: background about `#0f0f0f`, text about `#f0f0f0`. On dark surfaces use thin semi-transparent white borders (`rgba(255,255,255,0.08)`).

## Rules

- Name tokens by purpose (`--accent`, `--success`), never by hue (`--blue-500`).
- Write colors once in `:root`, use `var(--name)` everywhere else.
- No Tailwind indigo/violet (`#6366f1`, `#4f46e5`, `#8b5cf6`, `#7c3aed`) unless the user asks for it.
- No two-stop "trust" gradient (purple to blue, blue to cyan) on a hero; a flat surface and strong type look better.
- Gradients only to separate levels, never to decorate empty space.

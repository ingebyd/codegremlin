# Typography rules

> Type scale, line height, letter-spacing, font pairing, line length, three weights.
> Adapted from open-design craft/typography.md (Apache-2.0), itself adapted from refero_skill (MIT); trimmed.

## Type scale

Use a 1.2 or 1.25 scale, 6-8 sizes per page at most.

| Role | Size |
|---|---|
| Display | 48-72 px |
| H1 | 32-48 px |
| H2 | 24-32 px |
| H3 | 20-24 px |
| Body | 15-18 px |
| Small | 13-14 px |
| Caption | 11-12 px |

## Line height

| Text | Latin | CJK (Chinese, Japanese, Korean) |
|---|---|---|
| Display / H1 (32 px and more) | 1.0-1.2 | 1.3-1.4 |
| Body (15-18 px) | 1.5-1.6 | 1.7-1.8 |

## Letter-spacing

| Text | Letter-spacing |
|---|---|
| Body (14-18 px) | 0 |
| Small (11-13 px) | 0.01-0.02em |
| UI labels, buttons | 0.02em |
| ALL CAPS | 0.06-0.1em (required) |
| Headings 32 px+ | -0.01 to -0.02em |
| Display 48 px+ | -0.02 to -0.03em |

Negative tracking is for Latin only; CJK display text stays at 0.

## Fonts and weights

- At most 2 typefaces (display + body), always with a system fallback chain.
- Never `font-family: system-ui` alone on a heading; pair it with an intentional first choice.
- Three weights: 400 for reading, 500-550 for UI text, 600 for headlines and buttons. 700+ is rarely needed.
- Body copy 50-75 characters per line: `max-width: 65ch`.

## Common mistakes

- ALL CAPS without letter-spacing of at least 0.06em.
- Display text without negative tracking.
- More than 3 type sizes above the fold.
- `text-align: justify` on body copy.

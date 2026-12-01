# Design System Inspired by Slack
> Category: Productivity & SaaS
> Workplace communication platform. Aubergine-primary, multi-accent logo palette, light surfaces with dark sidebar, warm and approachable.
> Trimmed from open-design design-systems/slack/DESIGN.md (Apache-2.0).

## Visual Theme & Atmosphere
Slack's identity is built around the idea that work should feel human and even a little fun. The canonical surface is **light** - white content areas with a deep aubergine (`#4A154B`) sidebar - the inverse of dark-first tools. This contrast is intentional: the sidebar is a calm, always-present navigation anchor, while the content area is bright and open.

## Color Palette & Roles
### Brand Primary
| Token | Hex | Role |
|---|---|---|
| `--color-aubergine` | `#4A154B` | Sidebar background, primary brand color |
| `--color-aubergine-dark` | `#350d36` | Hover states on aubergine surfaces |
| `--color-aubergine-light` | `#611f69` | Active item highlight in sidebar |

### Logo Accent Colors (use sparingly - highlights, icons, marketing only)
| Token | Hex | Name | Role |
|---|---|---|---|
| `--color-blue` | `#36C5F0` | Sky Blue | Channel icons, links, info states |
| `--color-green` | `#2EB67D` | Teal Green | Online status, success states |
| `--color-yellow` | `#ECB22E` | Gold | Away status, warnings, highlights |
| `--color-red` | `#E01E5A` | Ruby | Notifications, errors, mentions badge |

### Surface & Background
| Token | Hex | Role |
|---|---|---|
| `--bg-primary` | `#FFFFFF` | Main message area, modals |
| `--bg-secondary` | `#F8F8F8` | Thread panels, secondary surfaces |
| `--bg-tertiary` | `#F1F1F1` | Input backgrounds, hover states |
| `--bg-sidebar` | `#4A154B` | Left sidebar (aubergine) |
| `--bg-sidebar-hover` | `rgba(255,255,255,0.1)` | Sidebar item hover |
| `--bg-sidebar-active` | `rgba(255,255,255,0.2)` | Active sidebar item |
| `--bg-message-hover` | `#F8F8F8` | Message row hover |

### Text Colors
| Token | Hex | Role |

## Typography Rules
### Typefaces
| Role | Official | Web Fallback |
|---|---|---|
| Display / Marketing Headings | Larsseit | `'Larsseit', 'Helvetica Neue', Arial, sans-serif` |
| UI / Body / Chrome | Slack Lato (custom) | `system-ui, -apple-system, BlinkMacSystemFont, sans-serif` |
| Code / Monospace | - | `'Monaco', 'Menlo', 'Courier New', monospace` |

> Slack uses **Larsseit** for marketing headlines and a custom Lato variant for in-product UI. For web use, `system-ui` is the safest fallback.

### Type Scale

| Level | Size | Weight | Line Height | Letter Spacing | Usage |
|---|---|---|---|---|---|
| Display XL | 48px | 800 | 1.1 | -1px | Marketing hero headlines |
| Display L | 36px | 700 | 1.15 | -0.5px | Section heroes |
| Heading 1 | 28px | 700 | 1.25 | normal | Modal titles, page headers |
| Heading 2 | 22px | 700 | 1.3 | normal | Card titles, settings sections |

## Layout Principles
### Three-Column Layout
```
┌──────────────┬──────────────────────────────┬─────────────┐
│   Sidebar    │        Message Area          │   Thread    │
│   (240px)    │          (flex: 1)           │  (400px)    │
│  #4A154B     │          #FFFFFF             │  optional   │
└──────────────┴──────────────────────────────┴─────────────┘
```

### Spacing System (4px base)
| Token | Value | Usage |
|---|---|---|
| `--space-1` | 4px | Tight gaps |

## Do's and Don'ts
### ✅ Do
- Use aubergine `#4A154B` for the sidebar - it is Slack's most iconic UI element
- Keep the main content area white and light
- Use `#1D1C1D` (near-black) for all body text, not pure black
- Bold channel names to show unread status - weight is the indicator
- Use the four accent colors only for semantic roles (success, warning, danger, info)
- Apply `border-left: 4px` on message attachments and embeds
- Show timestamps on hover only
- Use `#1264A3` for links and focus states
- Keep sidebar items compact: 28px height, 6px border-radius

### ❌ Don't
- Don't use a dark main content area - Slack is light-first
- Don't scatter blue/green/yellow/red as decorative accents
- Don't use pure black `#000000` for text
- Don't use speech bubbles - messages are flat rows

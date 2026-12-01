# Dashboard

> Admin or analytics screen: left sidebar, top bar, KPI cards, an inline SVG chart and a table.
> Adapted from open-design design-templates/dashboard (Apache-2.0); rewritten and trimmed.

1. Decide what the dashboard monitors (sales, traffic, incidents...). Use the user's numbers; without them, use plausible, specific metric names and values (never "Metric A") and label the page visibly as sample data.
2. Regions:
   - left sidebar 220-260 px: brand at the top, 6-8 nav links with SVG icons, the active one in the accent;
   - top bar: page title on the left, search and user on the right;
   - main: a row of 3-4 KPI cards (label, big number, change against the previous period), one main chart (full or 2/3 width), one secondary chart or table.
3. CSS Grid for the layout, Flexbox inside cards; `aside`, `header`, `main`, `section`.
4. Charts are inline SVG, no chart libraries: a line chart is a `<polyline>` with a light area fill, a bar chart is a row of `<rect>`s. Axis labels small and muted. See the `svg-chart` template.
5. Numbers in tabular figures (`font-variant-numeric: tabular-nums`); accent at most twice (active nav item, one chart highlight).
6. Show empty and loading states for at least one panel (see `state-coverage`).

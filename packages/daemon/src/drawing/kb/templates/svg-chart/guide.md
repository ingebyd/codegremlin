# SVG chart

> Bar or line chart drawn as inline SVG with axes, labels and a text alternative; no chart library.

- Compute the coordinates yourself: pick a `viewBox` (for example `0 0 640 360`), a plot area with margins (left 48, bottom 32), and map each value to y = bottom - value * height / max.
- Bars are `<rect>`s, lines are a `<polyline>` (plus a `<polygon>` with low opacity for an area); round the numbers.
- Gridlines thin and light (`stroke: var(--border)`), axis labels small and muted, values in tabular figures.
- One accent for the series that matters, neutral tones for the rest. Label series directly instead of a legend when possible.
- Accessibility: `role="img"`, `<title>` and `<desc>` with the key numbers, or a small table next to the chart.
- Use `viewBox` with `width="100%"` so the chart scales; no fixed pixel width.

The example is a self-contained page with a bar chart and a line chart.

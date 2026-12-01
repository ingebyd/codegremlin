# SVG diagram

> Flowchart, architecture or process diagram drawn as inline SVG: boxes, arrows with arrowheads, labels.

- Lay the nodes on a grid: fixed box size (for example 160x56), fixed gaps (80 px), left to right for flows, top to bottom for hierarchies. Compute every x and y; do not guess.
- Boxes: `<rect rx="8">` with `fill: var(--surface)` and `stroke: var(--border)`; text centered with `text-anchor="middle"` and `dominant-baseline="middle"`.
- Arrows: one `<marker>` in `<defs>` for the arrowhead, `<path>` or `<line>` with `marker-end`. Arrows end at the box edge, not its center.
- Highlight at most one node or path with the accent; group related nodes with a light background `<rect>` and a small label.
- Keep labels short (2-4 words); put details in a caption below.
- Accessibility: `role="img"`, `<title>` and `<desc>` describing the flow in one or two sentences.

The example is a self-contained page with a five-step flow and a branch.

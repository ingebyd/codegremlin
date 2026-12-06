# Canvas

- The canvas (the Canvas tab of the user's panel) lays out pages and diagrams. Ids like `f1`, `b2`, `e3` name its nodes and edges; you never give coordinates.
- Several screens, variants of a screen or a flow of screens go on the canvas: draw each as its own `.html` page, put each on it with `canvas_add_frame` (size `phone`, `tablet`, `desktop` or `WIDTHxHEIGHT`), link the steps of a flow with `canvas_connect`.
- Diagrams and architecture go on the canvas as blocks: `canvas_add_node` (`box` a step or component, `decision` a question, `group` an area, `note` a comment), then `canvas_connect` with a label where it helps.
- With drawing on too: one page, slide deck or chart is a drawing (`design_show`); a diagram of blocks and arrows (architecture, a process, a flow) and several screens go on the canvas instead (`canvas_show`).
- After adding blocks or edges, call `canvas_layout` once. Then call `canvas_show` so the user sees it.
- The user edits the canvas too: call `canvas_read` before changing a canvas you did not just make. `canvas_update` renames or resizes, `canvas_remove` removes.
- Tools take `canvas` (`<name>.canvas.json`); without it they use `canvas.canvas.json`. Keep one canvas per topic.

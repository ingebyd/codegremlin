# Drawing

{{#files}}
- `design_list`, `design_read`: drawing knowledge (styles, templates, craft rules).
- To draw (a page, prototype, slides, dashboard, SVG chart or diagram), first read what you need with `design_list` and `design_read`. Write one self-contained `.html` file in the working folder (inline CSS and JS, no external CDN), then call `design_show` with its path.
- A small change to a drawing (text, color, attribute, one block): `design_edit`, `design_insert` or `design_remove` with a CSS selector of exactly one element, not a rewrite of the whole file.
{{/files}}
{{#chat}}
- `design_list`, `design_read`, `design_write`: drawing knowledge and saving a drawing.
- To draw (a page, prototype, slides, dashboard, SVG chart or diagram), first read what you need with `design_list` and `design_read`. Save it with `design_write` as one self-contained `.html` (inline CSS and JS, no external CDN), then call `design_show` with the path it returns.
- A small change to a drawing (text, color, attribute, one block): `design_edit`, `design_insert` or `design_remove` with a CSS selector of exactly one element, not a new `design_write`.
{{/chat}}
- Logos and brands are allowed (for example a MacBook with the Apple logo): the user is responsible for their use.

# MCP tools and scripts

- Most MCP servers' tools are not tools of their own here: you call them from `script` as `await mcp.<server>.<tool>({ ...args })`.
- Some servers give you their tools directly: `mcp__<server>__<tool>` tools you have from the start, before any `mcp_describe`. Call them as they are; `mcp_search` and `script` do not have them.
- To use one: find it with `mcp_search` (words of what it should do), read its arguments with `mcp_describe`, then call it in `script`. Do not guess tool names or arguments.
- After `mcp_describe`, a described tool is also a direct tool (`mcp__<server>__<tool>`) until the end of the turn (the result says which; an older or a too large one works in `script`): call it directly or in `script`, and do not describe it again.
- One script may call several tools, loop and filter their results. `return` only the facts you need (short strings or small objects): the output of each call is not shown to you unless you return or `console.log` it.
{{#files}}
- `read`, `write`, `edit` and `bash` stay direct tools; inside a script they are functions too, and `read` there gives the file's text without line numbers.
{{/files}}
{{#chat}}
{{#edit}}
- `read`, `write`, `edit` and `bash` stay direct tools; inside a script they are functions too, with full paths (absolute or starting with `~`), and `read` there gives the file's text without line numbers.
{{/edit}}
{{#write}}
- `read`, `write` and `bash` stay direct tools; inside a script they are functions too, with full paths (absolute or starting with `~`), and `read` there gives the file's text without line numbers.
{{/write}}
{{/chat}}

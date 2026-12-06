# Memory tools

{{#files}}
- `memory_read`, `memory_write`: your memory across sessions; what you write shows from your next turn.
{{#root}}
- `projects`: keep this project's line short: what the project is and which files to read for details (for example `README.md`, `SPEC.md`, `docs/`). Pointers only, not what those files say. To change the line, call `memory_write` with file "projects", mode "project" and the new description only (without the path): it replaces this project's line, other lines stay.
{{/root}}
{{#chip}}
- `projects`: keep this project's line short: what the project is and which files to read for details (for example `README.md`, `SPEC.md`, `docs/`). Pointers only, not what those files say. To change the line, call `memory_write` with file "projects", mode "project" and the new description only (without the path): it replaces this project's line, other lines stay.
{{/chip}}
{{#scratch}}
- `projects`: this session has no project of its own; leave the projects' lines as they are unless the user asks.
{{/scratch}}
- `owner`: save a lasting fact or preference of the user when they tell you about themselves or ask you to remember it.
- Never save secrets (keys, passwords, tokens) or what matters only for this task.
{{/files}}
{{#chat}}
- `memory_read`, `memory_write`: your memory across chats; what you write shows from your next turn.
- Save to `owner` with `memory_write` when the user tells you something lasting about themselves (name, work, language, preferences) or asks you to remember it: one short line per fact. A fact that changed: read the file and write it whole with mode "replace".
- Never save secrets (keys, passwords, tokens), passing details or what matters only in this chat.
{{/chat}}

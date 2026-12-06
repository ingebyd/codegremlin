<!--
Code Gremlin skill (ROLE-188). Adapted from cloudflare/security-audit-skill (MIT, Copyright (c) 2025-2026
Cloudflare, Inc.): skills/security-audit/AI-AND-LLM.md and skills/security-audit/DESKTOP-MOBILE-AND-LOCAL-IPC.md.
Changed by Code Gremlin: rewritten and shortened for small local models; sub-agent instructions dropped. This comment
is not sent to the model. Notices: THIRD_PARTY_NOTICES.
-->
# Skill: security of agents, local daemons and desktop apps

Use with `security`. The same rule holds: name the attacker, the boundary and the result.

## AI agents, tools and MCP

- Prompt injection alone is not a finding. A finding needs code that lets outside content (a web page, a file, a tool or MCP result, memory) reach an action the user did not ask for or approve, or data that content's author may not read.
- Model output, tool descriptions and MCP replies are untrusted input. A prompt telling the model to behave is not a security control; only code checks count.
- Tool arguments from the model reach a shell, file path, URL or SQL: the handler must check them, the schema alone does not.
- Approval binding: the user approves one action, but the run uses changed arguments, another target, or a later turn. Check that the approval covers the exact tool, arguments and target.
- Memory: untrusted content saved to memory that later steers another session or a privileged step.
- Sub-agents and MCP: a delegated task gets more authority than it needs; results from it are trusted; a server can claim another server's tool name.

## Local daemon, IPC and desktop apps

- Who can talk to it: a socket, port or pipe that another local user, app or web page can reach without a check of the peer (token, OS credentials). A loopback port reachable from a browser page counts.
- A claimed identity in the request (a user or session id) instead of the channel's own identity.
- Webview: remote pages reaching the native bridge; check the origin on every call and after every navigation, not only at load.
- Deep links and file open: a link or file that runs a privileged action without the user's intent.
- Files: a path checked, then a symlink or a replaced file used; secrets readable by other users.

A user using their own authority on purpose is not a finding.

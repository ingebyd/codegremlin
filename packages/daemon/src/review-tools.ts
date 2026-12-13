// The tools of a read-only review session (REL-241, `SessionMeta.review`, `gremlin review`). The role limit of the
// reviewer and mode ask stop file changes and commands, but `ALWAYS_ALLOWED` (permissions/policy.ts) lets other tools
// change state outside the review without asking: `memory_write` among them. A review session therefore gets only the
// tools below at every run, and the permission check refuses any other call by name (a tool that got in some other way).
//
// Kept, and why each stays:
//   read          the review reads the changed files and the code around them (its whole job);
//   skill_read    the reviewer's own skills (`report`, `checklist`, `security`): texts of the role, read only;
//   memory_read   the user's memory as context (project conventions): read only;
//   update_plan   the session's own plan, shown in its transcript only;
//   chapter       a chapter mark in the session's own transcript only;
//   turn_summary  ends the turn with a summary in the session's own transcript only.
//
// Removed (everything else), and why:
//   write, edit, bash                      change files or run commands (also denied by the role and mode ask);
//   memory_write                           changes the user's shared agent memory (the finding);
//   start_task, message_task, list_tasks,  chips and subagents run turns of their own with their own tools;
//   start_subagent, list_subagents
//   propose_chip                           leaves a chip proposal card in the app;
//   ask_user, ask_parent, notify_parent    nobody answers a review (denied anyway in machine mode);
//   role_switch, tools_enable              would widen the role or turn on tool groups;
//   design_write, design_edit, design_remove, canvas_* , image_*
//                                          write files, start image servers, generate pictures;
//   design_show, canvas_show, browser_*, dev_server
//                                          act on the app's window, its built-in browser or start processes;
//   web_search, web_fetch                  reach the network and could carry the code out;
//   script and every MCP tool              an MCP server may do anything; Code Mode runs them;
//   design_list, design_read, canvas_read, chats_search, chat_read, color_contrast, mcp_search, mcp_describe
//                                          read only, but nothing a code review needs: kept out so the list stays short.

/** The tools a review session has, by name. */
export const REVIEW_TOOLS: ReadonlySet<string> = new Set(["read", "skill_read", "memory_read", "update_plan", "chapter", "turn_summary"]);

/** Whether a review session may have (and call) tool `name`. */
export function reviewAllows(name: string): boolean {
  return REVIEW_TOOLS.has(name);
}

/** The reason a review session's call of a tool it does not have is refused. */
export function reviewDeniedText(name: string): string {
  return `${name} is not available in a read-only review: only ${[...REVIEW_TOOLS].join(", ")}.`;
}

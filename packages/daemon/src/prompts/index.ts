/// <reference path="../embedded.d.ts" />
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// Embedded at build time: the daemon compiled into one executable (`bun build --compile`) has no
// files next to it, so the shipped templates come from the bundle, not from disk.
import chatText from "./chat.md" with { type: "text" };
import reviewText from "./review.md" with { type: "text" };
import scriptText from "./script.md" with { type: "text" };
import systemText from "./system.md" with { type: "text" };
import browserDoc from "./groups/browser.md" with { type: "text" };
import canvasDoc from "./groups/canvas.md" with { type: "text" };
import devServerDoc from "./groups/dev_server.md" with { type: "text" };
import drawingDoc from "./groups/drawing.md" with { type: "text" };
import memoryDoc from "./groups/memory.md" with { type: "text" };
import tasksDoc from "./groups/tasks.md" with { type: "text" };
import webDoc from "./groups/web.md" with { type: "text" };
import imageGenDoc from "./groups/image_gen.md" with { type: "text" };
import { platform } from "../platform/index.ts";
import type { ToolGroupName } from "../protocol.ts";

/**
 * The rules of each tool group (TOOL-173): what `tools_enable` gives the model, and what the system prompt carries for a
 * group that is on while no `tools_enable` result of it is in the context. Rendered like the system prompt.
 */
const GROUP_DOCS: Record<ToolGroupName, string> = {
  browser: browserDoc,
  web: webDoc,
  drawing: drawingDoc,
  canvas: canvasDoc,
  tasks: tasksDoc,
  memory: memoryDoc,
  dev_server: devServerDoc,
  image_gen: imageGenDoc,
};

/** The order of the documents when every group is in the prompt (no groups on demand), as the sections were before. */
const LEGACY_DOC_ORDER: readonly ToolGroupName[] = ["tasks", "drawing", "canvas", "memory", "web", "browser", "dev_server", "image_gen"];

/** The system prompt template shipped with the daemon (SPEC 6.2). */
export const SYSTEM_PROMPT_PATH = join(import.meta.dir, "system.md");
/** The system prompt of a chat session (POLISH-113): no folder; file tools with full paths only (POLISH-222). */
export const CHAT_PROMPT_PATH = join(import.meta.dir, "chat.md");
/** The system prompt of a read-only review session (REL-242): only the tools such a session has. */
export const REVIEW_PROMPT_PATH = join(import.meta.dir, "review.md");
/** Added to the system prompt in Code Mode (MCP-050): how to find MCP tools and call them from `script`. */
export const CODE_MODE_PROMPT_PATH = join(import.meta.dir, "script.md");

export interface PromptVars {
  cwd: string;
  /** Default: the platform's (`darwin` on macOS). */
  platform?: string;
  /** What `bash` is, where the platform's name does not say it (Windows, WIN-247). Default: the platform's; null: its line goes. */
  shell?: string | null;
  /** A chip without a worktree of its own: keeps `{{#shared}}` text, else `{{#own}}`. Default false. */
  shared?: boolean;
  /** The session is a chip (CHIP-023): keeps `{{#chip}}` sections, drops `{{#root}}` ones. Default false. */
  isChip?: boolean;
  /**
   * A background subagent (CHIP-217): keeps `{{#subagent}}` sections and drops `{{#root}}`, `{{#chip}}`, `{{#scratch}}`
   * and `{{#main}}` ones (what every other session keeps). Default false.
   */
  subagent?: boolean;
  /** The model's edit mode (SPEC 6.3): keeps `{{#edit}}` or `{{#write}}` sections. Default `edit`. */
  editMode?: "edit" | "write";
  /**
   * A session without a folder (POLISH-078): keeps `{{#scratch}}` sections and drops both `{{#root}}` and
   * `{{#chip}}` ones (no chips, no branch). Default false.
   */
  scratch?: boolean;
  /**
   * A chat session (POLISH-113): drops `{{#files}}` sections (about a working folder) and keeps `{{#chat}}` ones.
   * Default false.
   */
  chat?: boolean;
  /** The user's home folder, `{{home}}` (POLISH-222: a chat's `~`). Default: `os.homedir()`. */
  home?: string;
  /**
   * The memory digest (MEM-128): keeps `{{#memory}}` sections and fills `{{memory}}` with it. Absent: a daemon
   * without memory, the sections go.
   */
  memory?: string;
  /** Past chats can be searched (MEM-129): keeps `{{#search}}` sections. Default false. */
  search?: boolean;
  /** The web tools are on (WEB-135): keeps `{{#web}}` sections. Default false. */
  web?: boolean;
  /** The browser tools are there (BRW-157): keeps `{{#browser}}` sections. Default false. */
  browser?: boolean;
  /** The tool group list (TOOL-173): keeps `{{#groups}}` sections and fills `{{groups}}`. Absent or empty: they go. */
  groups?: string;
  /** Rendered group documents (TOOL-173) for `{{groupDocs}}` (its line goes when empty). */
  groupDocs?: string;
}

const EMBEDDED: Record<string, string> = {
  [SYSTEM_PROMPT_PATH]: systemText,
  [CHAT_PROMPT_PATH]: chatText,
  [REVIEW_PROMPT_PATH]: reviewText,
  [CODE_MODE_PROMPT_PATH]: scriptText,
};

/**
 * Reads a prompt template. Kept in a file so it can be tuned per model without code changes; the
 * shipped ones are embedded in the build, any other path is read from disk.
 */
export function loadPromptTemplate(path: string = SYSTEM_PROMPT_PATH): string {
  return Object.hasOwn(EMBEDDED, path) ? EMBEDDED[path]! : readFileSync(path, "utf8");
}

/**
 * Keeps `{{#root}}...{{/root}}` for root sessions and `{{#chip}}...{{/chip}}` for chips (a session without a
 * folder keeps neither, only `{{#scratch}}...{{/scratch}}`; a subagent only `{{#subagent}}...{{/subagent}}`, CHIP-217),
 * `{{#main}}...{{/main}}` for every session but a subagent, and
 * `{{#edit}}...{{/edit}}` or `{{#write}}...{{/write}}` by the edit mode (the markers go, the other kind of
 * section goes whole), then fills `{{cwd}}` and `{{platform}}`. Other `{{...}}` text is left as is.
 * `{{#files}}...{{/files}}` (about the file tools) stays unless `chat`, `{{#chat}}...{{/chat}}` only with it;
 * `{{#groups}}...{{/groups}}` only with a group list (TOOL-173); `{{#memory}}...{{/memory}}` only with `memory`,
 * which also fills `{{memory}}`.
 * Sections of one kind group do not nest; an edit-mode section may sit inside a root, chip or scratch one.
 */
export function renderPrompt(template: string, vars: PromptVars): string {
  const place = vars.subagent ? "subagent" : vars.scratch ? "scratch" : vars.isChip ? "chip" : "root";
  const keep = new Set([
    place,
    ...(vars.subagent ? [] : ["main"]),
    vars.editMode === "write" ? "write" : "edit",
    ...(vars.chat ? ["chat"] : ["files"]),
    ...(vars.groups ? ["groups"] : []),
    ...(vars.memory !== undefined ? ["memory"] : []),
    ...(vars.search ? ["search"] : []),
    ...(vars.web ? ["web"] : []),
    ...(vars.browser ? ["browser"] : []),
  ]);
  const section = (kinds: string) => new RegExp(`\\{\\{#(${kinds})\\}\\}\\n?([\\s\\S]*?)\\{\\{\\/\\1\\}\\}\\n?`, "g");
  const pick = (_m: string, kind: string, body: string) => (keep.has(kind) ? body : "");
  const shell = vars.shell === undefined ? platform.prompt.shell : vars.shell;
  const sections = template
    .replace(/^- Shell of .*\{\{shell\}\}\n/m, (line) => (shell ? line : ""))
    .replace(section("root|chip|scratch|subagent"), pick)
    .replace(section("main"), pick)
    .replace(/\{\{#(own|shared)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_m, kind: string, body: string) => ((kind === "shared") === !!vars.shared ? body : ""))
    .replace(section("edit|write"), pick)
    .replace(section("files|chat"), pick)
    .replace(section("groups"), pick)
    .replace(section("memory"), pick)
    .replace(section("search"), pick)
    .replace(section("web"), pick)
    .replace(section("browser"), pick)
    // The documents' line goes whole when there are none (no blank line left behind).
    .replace(/\{\{groupDocs\}\}\n?/g, vars.groupDocs ? "{{groupDocs}}\n" : "");
  const values: Record<string, string> = {
    shell: shell ?? "",
    cwd: vars.cwd,
    platform: vars.platform ?? platform.prompt.system,
    home: vars.home ?? homedir(),
    memory: vars.memory?.trim() ?? "",
    groups: vars.groups?.trim() ?? "",
    groupDocs: vars.groupDocs?.trim() ? `${vars.groupDocs.trim()}\n` : "",
  };
  return sections.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key]! : match,
  ).trimEnd();
}

/** What `systemPromptBuilder` builds a prompt from. `memory`: the digest (MEM-128), absent without memory. */
export interface PromptContext {
  cwd: string;
  /** A chip without a worktree of its own. */
  shared?: boolean;
  isChip?: boolean;
  /** A background subagent (CHIP-217). */
  subagent?: boolean;
  editMode?: "edit" | "write";
  codeMode?: boolean;
  scratch?: boolean;
  chat?: boolean;
  /** A chat's home folder (POLISH-222). Default: `os.homedir()`. */
  home?: string;
  memory?: string;
  search?: boolean;
  web?: boolean;
  browser?: boolean;
  /**
   * Tool groups on demand (TOOL-173): the groups of the session, listed with a line each (`{{groups}}`), whose tools
   * come with `tools_enable`. Absent: every group's tools are there from the start, and so are their documents.
   */
  groups?: readonly { name: string; line: string }[];
  /** The `canvas_*` tools are there (CNV-171): without `groups`, their rules go in the prompt. Default false. */
  canvas?: boolean;
  /** The image tools are there (IMG-202): without `groups`, their rules go in the prompt. Default false. */
  imageGen?: boolean;
  /** With `groups`: the groups whose documents go in the prompt (on, and not given by a `tools_enable` result in the context). */
  groupDocs?: readonly ToolGroupName[];
  /**
   * The session's role (ROLE-186): its text and skill list (`rolePrompt`), put before the `# Rules` heading. Absent or
   * empty (a base role): the prompt is as without roles.
   */
  role?: string;
  /**
   * A read-only review session (REL-242): the names of the tools it has (review-tools.ts). Its prompt is `review.md` with
   * the lines of these tools only; nothing of the ordinary prompt, the groups or Code Mode goes in.
   */
  reviewTools?: readonly string[];
}

/** The rules of group `name` for a session like `ctx` (TOOL-173): what `tools_enable` returns. */
export function renderGroupDoc(name: ToolGroupName, ctx: PromptContext): string {
  return renderPrompt(GROUP_DOCS[name], { cwd: ctx.chat ? "" : ctx.cwd, isChip: ctx.isChip, subagent: ctx.subagent, editMode: ctx.editMode, scratch: ctx.chat ? false : ctx.scratch, chat: ctx.chat });
}

/** The documents in a prompt: the ones asked for, or (no groups on demand) every group's the session has, as before TOOL-173. */
function docsOf(ctx: PromptContext): string {
  const names = ctx.groups
    ? (ctx.groupDocs ?? [])
    : LEGACY_DOC_ORDER.filter((g) => {
        if (g === "tasks") return !ctx.chat && !ctx.scratch && !ctx.isChip && !ctx.subagent;
        if (g === "memory") return ctx.memory !== undefined;
        if (g === "web") return !!ctx.web;
        if (g === "browser") return !!ctx.browser;
        // The dev server's line was in the tool list of a session with a folder (BRW-155); it is short.
        if (g === "dev_server") return false;
        // The canvas tools came after groups on demand (CNV-171): a daemon with every tool at once has them only
        // when they were asked for, and then their rules.
        if (g === "canvas") return !!ctx.canvas;
        // The image tools came after groups on demand too (IMG-202).
        if (g === "image_gen") return !!ctx.imageGen;
        return true;
      });
  return names.map((g) => renderGroupDoc(g, ctx)).join("\n\n");
}

/**
 * System prompt builder for `SessionManager`: the templates are read once. With `codeMode` (a turn that has
 * MCP tools through Code Mode), the Code Mode section goes before the `# Rules` heading.
 */
export function systemPromptBuilder(
  path?: string,
  codeModePath: string = CODE_MODE_PROMPT_PATH,
  chatPath: string = CHAT_PROMPT_PATH,
): (ctx: PromptContext) => string {
  const template = loadPromptTemplate(path);
  const code = loadPromptTemplate(codeModePath);
  const withCode = insertSection(template, code);
  // A chat session (POLISH-113) has a prompt of its own: nothing about files, folders or a repository.
  const chat = loadPromptTemplate(chatPath);
  const chatWithCode = insertSection(chat, code);
  const review = loadPromptTemplate(REVIEW_PROMPT_PATH);
  return (ctx) => {
    if (ctx.reviewTools) {
      const has = new Set(ctx.reviewTools);
      const own = review.replace(/^- `(\w+)`:.*\n/gm, (line, name: string) => (has.has(name) ? line : ""));
      const text = renderPrompt(own, { cwd: ctx.cwd, memory: ctx.memory });
      return ctx.role?.trim() ? insertSection(text, ctx.role).trimEnd() : text;
    }
    const { cwd, shared, isChip, subagent, editMode, codeMode, scratch, chat: isChat, memory, search, web, browser } = ctx;
    const groups = ctx.groups?.map((g) => `- \`${g.name}\`: ${g.line}`).join("\n");
    const groupDocs = docsOf(ctx);
    const text = isChat
      ? renderPrompt(codeMode ? chatWithCode : chat, { cwd: "", ...(ctx.home !== undefined ? { home: ctx.home } : {}), editMode, chat: true, memory, search: !!search, web: !!web, browser: !!browser, groups, groupDocs })
      : renderPrompt(codeMode ? withCode : template, { cwd, shared, isChip, subagent, editMode, scratch, memory, web: !!web, browser: !!browser, groups, groupDocs });
    return ctx.role?.trim() ? insertSection(text, ctx.role).trimEnd() : text;
  };
}

/** Puts `section` before the `# Rules` heading, or at the end when there is none (from the Code Mode spike). */
export function insertSection(template: string, section: string): string {
  const at = template.indexOf("\n# Rules");
  const text = `\n${section.trim()}\n`;
  return at === -1 ? `${template.trimEnd()}\n${text}` : `${template.slice(0, at)}${text}${template.slice(at)}`;
}

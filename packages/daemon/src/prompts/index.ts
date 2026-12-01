/// <reference path="../embedded.d.ts" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
// Embedded at build time: the daemon compiled into one executable (`bun build --compile`) has no
// files next to it, so the shipped templates come from the bundle, not from disk.
import chatText from "./chat.md" with { type: "text" };
import scriptText from "./script.md" with { type: "text" };
import systemText from "./system.md" with { type: "text" };

/** The system prompt template shipped with the daemon (SPEC 6.2). */
export const SYSTEM_PROMPT_PATH = join(import.meta.dir, "system.md");
/** The system prompt of a chat session (POLISH-113): no folder, no file tools. */
export const CHAT_PROMPT_PATH = join(import.meta.dir, "chat.md");
/** Added to the system prompt in Code Mode (MCP-050): how to find MCP tools and call them from `script`. */
export const CODE_MODE_PROMPT_PATH = join(import.meta.dir, "script.md");

export interface PromptVars {
  cwd: string;
  /** Default: `process.platform` (`darwin` on macOS). */
  platform?: string;
  /** The session is a chip (CHIP-023): keeps `{{#chip}}` sections, drops `{{#root}}` ones. Default false. */
  isChip?: boolean;
  /** The model's edit mode (SPEC 6.3): keeps `{{#edit}}` or `{{#write}}` sections. Default `edit`. */
  editMode?: "edit" | "write";
  /**
   * A session without a folder (POLISH-078): keeps `{{#scratch}}` sections and drops both `{{#root}}` and
   * `{{#chip}}` ones (no chips, no branch). Default false.
   */
  scratch?: boolean;
  /** A chat session (POLISH-113): drops `{{#files}}` sections (no file tools). Default false. */
  chat?: boolean;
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
}

const EMBEDDED: Record<string, string> = {
  [SYSTEM_PROMPT_PATH]: systemText,
  [CHAT_PROMPT_PATH]: chatText,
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
 * folder keeps neither, only `{{#scratch}}...{{/scratch}}`), and
 * `{{#edit}}...{{/edit}}` or `{{#write}}...{{/write}}` by the edit mode (the markers go, the other kind of
 * section goes whole), then fills `{{cwd}}` and `{{platform}}`. Other `{{...}}` text is left as is.
 * `{{#files}}...{{/files}}` (about the file tools) stays unless `chat`; `{{#memory}}...{{/memory}}` only with `memory`,
 * which also fills `{{memory}}`.
 * Sections of one kind group do not nest; an edit-mode section may sit inside a root, chip or scratch one.
 */
export function renderPrompt(template: string, vars: PromptVars): string {
  const place = vars.scratch ? "scratch" : vars.isChip ? "chip" : "root";
  const keep = new Set([
    place,
    vars.editMode === "write" ? "write" : "edit",
    ...(vars.chat ? [] : ["files"]),
    ...(vars.memory !== undefined ? ["memory"] : []),
    ...(vars.search ? ["search"] : []),
    ...(vars.web ? ["web"] : []),
    ...(vars.browser ? ["browser"] : []),
  ]);
  const section = (kinds: string) => new RegExp(`\\{\\{#(${kinds})\\}\\}\\n?([\\s\\S]*?)\\{\\{\\/\\1\\}\\}\\n?`, "g");
  const pick = (_m: string, kind: string, body: string) => (keep.has(kind) ? body : "");
  const sections = template.replace(section("root|chip|scratch"), pick).replace(section("edit|write"), pick).replace(section("files"), pick).replace(section("memory"), pick).replace(section("search"), pick).replace(section("web"), pick).replace(section("browser"), pick);
  const values: Record<string, string> = { cwd: vars.cwd, platform: vars.platform ?? process.platform, memory: vars.memory?.trim() ?? "" };
  return sections.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key]! : match,
  ).trimEnd();
}

/** What `systemPromptBuilder` builds a prompt from. `memory`: the digest (MEM-128), absent without memory. */
export interface PromptContext {
  cwd: string;
  isChip?: boolean;
  editMode?: "edit" | "write";
  codeMode?: boolean;
  scratch?: boolean;
  chat?: boolean;
  memory?: string;
  search?: boolean;
  web?: boolean;
  browser?: boolean;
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
  return ({ cwd, isChip, editMode, codeMode, scratch, chat: isChat, memory, search, web, browser }) =>
    isChat
      ? renderPrompt(codeMode ? chatWithCode : chat, { cwd: "", editMode, chat: true, memory, search: !!search, web: !!web, browser: !!browser })
      : renderPrompt(codeMode ? withCode : template, { cwd, isChip, editMode, scratch, memory, web: !!web, browser: !!browser });
}

/** Puts `section` before the `# Rules` heading, or at the end when there is none (from the Code Mode spike). */
export function insertSection(template: string, section: string): string {
  const at = template.indexOf("\n# Rules");
  const text = `\n${section.trim()}\n`;
  return at === -1 ? `${template.trimEnd()}\n${text}` : `${template.slice(0, at)}${text}${template.slice(at)}`;
}

// Tool groups (TOOL-173, SPEC 6.15): a session's tools split into the core, always there, and groups the model
// turns on with `tools_enable` (or the daemon turns on by its rules). A group's tools come with its rules (a document
// in `prompts/groups/`). Enabling a group grants nothing: permissions and taint work on each tool call as before.
import { isBrowserTool } from "./browser/tools.ts";
import { CANVAS_TOOLS } from "./canvas/tools.ts";
import { DESIGN_LIST_TOOL, DESIGN_READ_TOOL } from "./drawing/tools.ts";
import { DESIGN_EDIT_TOOL, DESIGN_INSERT_TOOL, DESIGN_REMOVE_TOOL } from "./drawing/edit.ts";
import { DESIGN_WRITE_TOOL } from "./drawing/write.ts";
import { TOOL_GROUP_NAMES, type ToolGroupName } from "./protocol.ts";
import { DESIGN_SHOW_TOOL } from "./tools/design-show.ts";
import { IMAGE_GEN_TOOLS } from "./tools/image-gen.ts";

export interface ToolGroupDef {
  name: ToolGroupName;
  /** One line of the base prompt's list: what the group does, 5-10 words. */
  line: string;
  /** Whether tool `name` belongs to the group. */
  has(name: string): boolean;
}

const named =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

/** The registry, in the order of `TOOL_GROUP_NAMES`. A tool of no group is core. */
export const TOOL_GROUPS: readonly ToolGroupDef[] = [
  { name: "browser", line: "the built-in browser the user sees: open, read and click sites", has: isBrowserTool },
  { name: "web", line: "search the web and read pages", has: named("web_search", "web_fetch") },
  {
    name: "drawing",
    line: "draw pages, prototypes, slides, charts and diagrams as HTML",
    has: named(DESIGN_LIST_TOOL, DESIGN_READ_TOOL, DESIGN_WRITE_TOOL, DESIGN_EDIT_TOOL, DESIGN_INSERT_TOOL, DESIGN_REMOVE_TOOL, DESIGN_SHOW_TOOL),
  },
  { name: "canvas", line: "a canvas: screens side by side, flows, diagrams of blocks", has: named(...CANVAS_TOOLS) },
  { name: "tasks", line: "background tasks: other agents doing independent work", has: named("start_task", "message_task", "list_tasks") },
  { name: "memory", line: "save to and read your memory of the user and projects", has: named("memory_read", "memory_write") },
  { name: "dev_server", line: "run a web project's dev server and get its URL", has: named("dev_server") },
  { name: "image_gen", line: "generate pictures on a local ComfyUI or Draw Things", has: named(...IMAGE_GEN_TOOLS) },
];

export const TOOLS_ENABLE_TOOL = "tools_enable";

export function isToolGroupName(name: unknown): name is ToolGroupName {
  return typeof name === "string" && (TOOL_GROUP_NAMES as readonly string[]).includes(name);
}

export function groupDef(name: ToolGroupName): ToolGroupDef {
  return TOOL_GROUPS.find((g) => g.name === name)!;
}

/** The group of tool `name`; undefined for a core tool. */
export function groupOfTool(name: string): ToolGroupName | undefined {
  return TOOL_GROUPS.find((g) => g.has(name))?.name;
}

/** Group names as stored (a record, the settings): known ones only, each once, in their order. */
export function cleanGroups(raw: unknown): ToolGroupName[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolGroupName[] = [];
  for (const x of raw) if (isToolGroupName(x) && !out.includes(x)) out.push(x);
  return out;
}

// ---- turned on by the daemon (no model call) ----

/** A web address in a message: `http(s)://...` or `www.<name>.<tld>`. */
const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi;
/**
 * A link to a local address: the browser opens it, `web_fetch` refuses it. The host is enough (`URL_RE` stops before
 * the `]` of `[::1]`, and a sentence may end right after the address).
 */
const LOCAL_RE = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]?|0\.0\.0\.0)(?=$|[:/?#\]]|[.,;!?]+$)/i;
/** A local address with a port and no scheme (`localhost:5173`), which `URL_RE` does not see. */
const BARE_LOCAL_RE = /(?<![\w./-])(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0):\d{1,5}(?!\d)/i;

/**
 * A case-insensitive pattern whose `\b` is a Unicode word boundary: JavaScript's `\b` knows only ASCII letters, so
 * `\bчип` would never match.
 */
export function words(source: string, flags = "iu"): RegExp {
  const boundary = String.raw`(?:(?<![\p{L}\p{N}_])(?=[\p{L}\p{N}_])|(?<=[\p{L}\p{N}_])(?![\p{L}\p{N}_]))`;
  return new RegExp(source.replaceAll(String.raw`\b`, boundary), flags);
}

/** Words that ask to see a site (Russian stems and English), or name the browser. */
const BROWSER_RE = words(String.raw`(?:открой|открыть|откройте|покажи|показать|зайди|зайти|перейди|перейти)\s[^.!?\n]{0,40}?(?:сайт|страниц|ссылк|url|адрес)|браузер|\bbrowser\b|\bopen (?:the |this |that |a )?(?:site|page|website|web ?page|url|link)\b`);
const WEB_RE = words(String.raw`в интернете|\bв сети\b|погугли|загугли|поищи в (?:интернете|сети)|найди в (?:интернете|сети)|\bsearch (?:the )?(?:web|internet|online)\b|\bweb search\b|\bgoogle (?:it|this|that)\b|\blook (?:it |this |that )?up online\b`);
const DRAWING_RE = words(String.raw`нарису|рисун|\bмакет|прототип|слайд|презентаци|дашборд|диаграмм|\bсхему\b|инфографик|\bdraw\b|\bdrawing\b|\bmock-?ups?\b|\bprototype|\bslides?\b|\bdashboard|\bdiagram|\bwireframe|\binfographic|(?:^|\n)Comments on the preview of `);
/**
 * Words that ask for a canvas (CNV-171): the canvas itself, a flow of screens, a diagram («схема», not «схемы» of a
 * database), several variants of a screen. Russian stems and English.
 */
const CANVAS_RE = words(String.raw`холст|\bcanvas\b|\bсхем(?:а|у|ой|е)\b(?!\s+(?:баз|бд|данных|таблиц))|\bфлоу|\bflowchart|\buser ?flows?\b|\bscreen flows?\b|вариант\p{L}*\s+(?:экран|страниц|дизайн|макет)|(?:нарису|рисун|макет|дизайн|экран|страниц|прототип)[^.!?\n]{0,40}?(?:\bдва|\bдве|\bтри|\bчетыре|\bпять|несколько|\b\d+)\s+(?:\p{L}+\s+)?вариант|\b(?:draw|design|mock|sketch|screen|page|layout)[^.!?\n]{0,40}?\b(?:two|three|four|five|several|multiple|\d+) (?:\w+ )?(?:variants|variations|versions)\b|\bscreen variants\b`);
const MEMORY_RE = words(String.raw`запомни|запомнить|помнишь|\bremember (?:this|that|me|my|it)\b|\bdo you remember\b`);
const TASKS_RE = words(String.raw`\bчип|в фоне|фонов(?:ую|ой|ые|ых) задач|параллельн|\bbackground tasks?\b|\bstart (?:a )?(?:background )?task\b|\bchips?\b|\bin parallel\b`);
/**
 * Words that ask for a generated picture (IMG-202): «сгенерируй/создай картинку (изображение, иллюстрацию, фото)», a
 * picture «нарисуй» asks for, an image model named; English «generate an image», «text to image». Plain «нарисуй» also
 * turns on `drawing`: the model picks.
 */
const IMAGE_GEN_RE = words(String.raw`нарису|(?:сгенерир|генерир|создай|сделай)\p{L}*\s+(?:мне\s+)?(?:\p{L}+\s+)?(?:картинк|изображени|иллюстрац|фото|аватар|обложк|логотип|иконк)|генераци\p{L}*\s+(?:картин|изображени)|\bgenerate (?:an? |the |some )?(?:\w+ )?(?:image|picture|illustration|photo|avatar|logo|icon)s?\b|\btext[- ]to[- ]image\b|\bimage generation\b|\bcomfy ?ui\b|\bdraw things\b|\bstable diffusion\b|\bdraw (?:me |a |an )`);
const DEV_SERVER_RE = words(String.raw`\bdev[- ]?(?:server|сервер)|дев[- ]?сервер|запусти (?:проект|сайт|приложение|сервер)|\b(?:npm|pnpm|yarn|bun) (?:run )?dev\b|\brun the (?:dev )?server\b`);

/**
 * The groups a message asks for by its words and links (TOOL-173): rules a test can check, no model call. A link
 * reads the page (`web`) where the web tools are there, else opens it (`browser`); a local address opens it.
 * `available`: the session's groups, the only ones a rule may give.
 */
export function autoGroups(text: string, available: ReadonlySet<ToolGroupName>): ToolGroupName[] {
  const out = new Set<ToolGroupName>();
  const add = (g: ToolGroupName) => {
    if (available.has(g)) out.add(g);
  };
  for (const url of text.match(URL_RE) ?? []) {
    if (LOCAL_RE.test(url)) add("browser");
    else if (available.has("web")) add("web");
    else add("browser");
  }
  if (BARE_LOCAL_RE.test(text)) add("browser");
  if (BROWSER_RE.test(text)) add("browser");
  if (WEB_RE.test(text)) add("web");
  if (DRAWING_RE.test(text)) add("drawing");
  if (CANVAS_RE.test(text)) add("canvas");
  if (MEMORY_RE.test(text)) add("memory");
  if (TASKS_RE.test(text)) add("tasks");
  if (DEV_SERVER_RE.test(text)) add("dev_server");
  if (IMAGE_GEN_RE.test(text)) add("image_gen");
  return TOOL_GROUP_NAMES.filter((g) => out.has(g));
}

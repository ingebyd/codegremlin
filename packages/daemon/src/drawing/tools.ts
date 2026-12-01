// The drawing knowledge tools (DES-142, SPEC «Рисование»): design_list and design_read over the catalog in kb/
// (craft rules, design systems, templates taken from open-design, see kb/SOURCES.md). Every session has them (chat,
// code, chips), never asked about: they only read text embedded in the daemon. The system prompt holds only a short
// rule; the knowledge reaches the context when the model asks for it.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { textResult, throwIfAborted } from "../tools/common.ts";
import { KB, type KbEntry, type KbKind } from "./kb/index.ts";

export const DESIGN_LIST_TOOL = "design_list";
export const DESIGN_READ_TOOL = "design_read";
export const KB_KINDS: readonly KbKind[] = ["craft", "system", "template"];
/** Most characters `design_read` returns (about 4k tokens): one drawing's budget of knowledge. */
export const MAX_READ_CHARS = 16_000;
/** Longest summary in the catalog, characters: one short line per entry. */
export const MAX_SUMMARY_CHARS = 110;

const KIND_TITLES: Record<KbKind, string> = {
  craft: "Craft rules (read the ones you need before drawing)",
  system: "Design systems (styles: DESIGN.md + tokens.css; brands allowed)",
  template: "Templates (guide + example to copy)",
};

const kindParam = Type.Union([Type.Literal("craft"), Type.Literal("system"), Type.Literal("template")], {
  description: "`craft` (rules), `system` (styles), `template` (page, slides, dashboard, chart...); omit for all",
});
const listParams = Type.Object({ kind: Type.Optional(kindParam) });
const readParams = Type.Object({ name: Type.String({ description: "An entry name from design_list, e.g. `color`, `stripe`, `slides`" }) });

function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 3).trimEnd()}...`;
}

/** The compact catalog: per kind a title line, then `name: summary` lines. */
export function catalogText(kind?: KbKind, entries: readonly KbEntry[] = KB): string {
  const kinds = kind ? [kind] : KB_KINDS;
  const blocks = kinds.map((k) => {
    const lines = entries.filter((e) => e.kind === k).map((e) => `- ${e.name}: ${oneLine(e.summary, MAX_SUMMARY_CHARS)}`);
    return [`${KIND_TITLES[k]}:`, ...(lines.length ? lines : ["(none)"])].join("\n");
  });
  return `${blocks.join("\n\n")}\n\nRead one with design_read(name).`;
}

export function findEntry(name: string, entries: readonly KbEntry[] = KB): KbEntry | undefined {
  const key = name.trim().toLowerCase();
  return entries.find((e) => e.name === key);
}

/** An entry's files one after another, each under a `--- <file> ---` line, cut at `max` characters. */
export function entryText(entry: KbEntry, max: number = MAX_READ_CHARS): { text: string; truncated: boolean; chars: number } {
  const full = entry.parts.map((p) => `--- ${p.file} ---\n${p.text.trimEnd()}`).join("\n\n");
  // Upstream prose sometimes names other values than its token file: the tokens are what gets pasted, so they win.
  const rule = entry.kind === "system" ? "Copy the :root block of tokens.css and use var(--name); where DESIGN.md names other colors or fonts, tokens.css wins.\n\n" : "";
  const head = `${entry.name} (${entry.kind}): ${entry.summary}\n\n${rule}`;
  const body = head + full;
  if (body.length <= max) return { text: body, truncated: false, chars: body.length };
  const note = `\n\n[truncated: ${body.length} characters, shown ${max}]`;
  return { text: body.slice(0, Math.max(0, max - note.length)) + note, truncated: true, chars: body.length };
}

export interface DesignListDetails {
  kind: KbKind | null;
  count: number;
}

export interface DesignReadDetails {
  name: string;
  kind: KbKind;
  chars: number;
  truncated: boolean;
}

export function createDesignListTool(entries: readonly KbEntry[] = KB): AgentTool<typeof listParams, DesignListDetails> {
  return {
    name: DESIGN_LIST_TOOL,
    label: "Design catalog",
    description: "List the drawing knowledge: craft rules, design systems (styles, brands included) and templates. Use before drawing a page, slides, a dashboard or an SVG chart or diagram.",
    parameters: listParams,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const kind = args.kind ?? null;
      if (kind !== null && !KB_KINDS.includes(kind)) throw new Error(`design_list: \`kind\` must be one of ${KB_KINDS.join(", ")}`);
      const count = entries.filter((e) => kind === null || e.kind === kind).length;
      return textResult(catalogText(kind ?? undefined, entries), { kind, count });
    },
  };
}

export function createDesignReadTool(entries: readonly KbEntry[] = KB, max: number = MAX_READ_CHARS): AgentTool<typeof readParams, DesignReadDetails> {
  return {
    name: DESIGN_READ_TOOL,
    label: "Read design knowledge",
    description: `Read one entry of design_list: rules, a design system (DESIGN.md + tokens.css) or a template (guide + example). At most ${max} characters.`,
    parameters: readParams,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const entry = typeof args.name === "string" ? findEntry(args.name, entries) : undefined;
      if (!entry) throw new Error(`design_read: no entry named ${JSON.stringify(args.name)}; call design_list to see the names`);
      const { text, truncated, chars } = entryText(entry, max);
      return textResult(text, { name: entry.name, kind: entry.kind, chars, truncated });
    },
  };
}

/** Both tools of a session. */
export function createDrawingTools(): [AgentTool<typeof listParams, DesignListDetails>, AgentTool<typeof readParams, DesignReadDetails>] {
  return [createDesignListTool(), createDesignReadTool()];
}

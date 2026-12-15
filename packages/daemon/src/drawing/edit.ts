// design_edit, design_insert, design_remove (CNV-170, SPEC «Рисование»): point edits of an HTML drawing, so a small
// model changes a word, a color or one block without writing the whole page again. The file is found by the same rules
// as `design_show` (`design-path.ts`): a chat's drawings folder, a code session's working folder, `.html` / `.htm`
// only, no `..`, no symbolic link out. The element is named by a selector that must match exactly one
// (`html-edit.ts`); everything outside the change keeps its bytes. The new file replaces the old one in one rename
// (the preview never sees half a file), under the same per-file lock as `edit`. The HTML linter (DES-143) runs after
// the change, like after `design_write`.
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, open, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { resolveDesignPath, type DesignPathError } from "../design-path.ts";
import { platform } from "../platform/index.ts";
import { explainFileError, textResult, throwIfAborted, withFileLock } from "../tools/common.ts";
import { editElement, insertHtml, removeElement, trimSelector, type AttrValue, type EditOutcome, type InsertPosition } from "./html-edit.ts";
import type { AfterWriteResult, HtmlAfterWrite } from "./write.ts";

export const DESIGN_EDIT_TOOL = "design_edit";
export const DESIGN_INSERT_TOOL = "design_insert";
export const DESIGN_REMOVE_TOOL = "design_remove";
/** The three point-edit tools: asked about like `edit` in a code session (`permissions/policy.ts`). */
export const DESIGN_EDIT_TOOLS: ReadonlySet<string> = new Set([DESIGN_EDIT_TOOL, DESIGN_INSERT_TOOL, DESIGN_REMOVE_TOOL]);

const fileParam = Type.String({ description: "The .html file" });
const selectorParam = Type.String({ description: "CSS selector of one element (tag, #id, .class, [attr=v], :nth-of-type(n); space or >)" });

const editParams = Type.Object({
  file: fileParam,
  selector: selectorParam,
  text: Type.Optional(Type.String({ description: "New plain text" })),
  // Values are checked by the edit itself: a short schema costs small models less context.
  attrs: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Attributes to set; null removes" })),
  style: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "CSS properties to set; null removes" })),
});
const insertParams = Type.Object({
  file: fileParam,
  selector: selectorParam,
  position: Type.String({ description: "before, after, prepend or append" }),
  html: Type.String({ description: "HTML fragment" }),
});
const removeParams = Type.Object({ file: fileParam, selector: selectorParam });

export type DesignEditAction = "edit" | "insert" | "remove";

export interface DesignEditDetails {
  path: string;
  bytes: number;
  action: DesignEditAction;
  selector: string;
  /** `design_insert`: where. */
  position?: InsertPosition;
  [key: string]: unknown;
}

export interface DesignEditOptions {
  /** The folder the session draws in (`designRoot`): a chat's drawings folder or the working folder. */
  root: () => string;
  /** The root is a folder the app made (`strictDesignRoot`): it may not be a symbolic link. */
  strictRoot: boolean;
  /** Is the session a chat: a bare name without `.html` gets it, like `design_write`. */
  chat: boolean;
  /** Runs after the change with the new text: the HTML linter. Its result is added to the tool's. */
  afterWrite?: HtmlAfterWrite;
  /** Largest file after the change, bytes of UTF-8 (a chat: `design_write`'s limit). */
  maxBytes?: number;
}

/** What the model reads when the file is refused. */
const REFUSED: Record<DesignPathError, string> = {
  session_unknown: "this session has no drawings folder yet; draw the page first",
  outside: "the file is outside the session's folder; only drawings inside it can be changed",
  not_html: "only a .html or .htm file can be changed with this tool",
  missing: "no such file; check the name or draw the page first",
};

/** The real path of the drawing `file` names, or an error the model can act on. */
async function drawingPath(tool: string, opts: DesignEditOptions, file: unknown): Promise<string> {
  let name = typeof file === "string" ? file.trim() : "";
  if (!name) throw new Error(`${tool}: \`file\` is empty`);
  // A chat names drawings like `design_write` does: `card` is `card.html`.
  if (opts.chat && !/[/\\]/.test(name) && !/\.[^.\s]+$/u.test(name)) name = `${name}.html`;
  const r = await resolveDesignPath(opts.root(), name, { strictRoot: opts.strictRoot });
  if (!r.ok) throw new Error(`${tool}: ${REFUSED[r.code]}`);
  return r.path;
}

/** Throws when `file` no longer resolves to `path` (a folder on the way was replaced). */
async function samePath(tool: string, opts: DesignEditOptions, file: unknown, path: string): Promise<void> {
  const again = await drawingPath(tool, opts, file);
  if (again !== path) throw new Error(`${tool}: the path of ${basename(path)} changed; nothing written`);
}

/** Reads the file as UTF-8 text (a BOM kept), refusing other bytes: a rewrite would replace them. */
function decode(tool: string, bytes: Buffer, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${tool}: ${basename(path)} is not valid UTF-8 text`);
  }
}

/** Writes `text` over `path` through a temp file in its folder and a rename, keeping the file's mode. */
async function replaceFile(path: string, text: string, mode: number): Promise<void> {
  const temp = join(dirname(path), `.tmp-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(temp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temp, mode & 0o7777);
    await platform.replaceFile(temp, path);
  } catch (err) {
    await unlink(temp).catch(() => {});
    explainFileError(err, basename(path));
    throw err;
  }
}

/** One point edit: find the file, change its text under the lock, write it, lint it. */
async function run(
  tool: string,
  opts: DesignEditOptions,
  file: unknown,
  signal: AbortSignal | undefined,
  change: (html: string) => EditOutcome,
  describe: (path: string, outcome: EditOutcome) => string,
  details: { action: DesignEditAction; selector: string; position?: InsertPosition },
) {
  throwIfAborted(signal);
  const path = await drawingPath(tool, opts, file);
  const { outcome, bytes } = await withFileLock(
    path,
    async () => {
      // The lock may have been held by another session while this run was stopped.
      throwIfAborted(signal);
      // The folders may have changed while the call waited for the lock: the path is checked again under it, and the
      // file read is the one checked (no symbolic link followed, the same device and inode).
      await samePath(tool, opts, file, path);
      const folder = await stat(dirname(path));
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let info: Stats;
      let bytesRead: Buffer;
      try {
        info = await handle.stat();
        if (!info.isFile()) throw new Error(`${tool}: ${basename(path)} is not a regular file`);
        const named = await stat(path);
        if (named.dev !== info.dev || named.ino !== info.ino) throw new Error(`${tool}: ${basename(path)} changed while it was read; try again`);
        bytesRead = await handle.readFile();
      } finally {
        await handle.close();
      }
      const before = decode(tool, bytesRead, path);
      let outcome: EditOutcome;
      try {
        outcome = change(before);
      } catch (err) {
        throw new Error(`${tool}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (outcome.html === before) throw new Error(`${tool}: the file would not change; nothing written`);
      const bytes = Buffer.byteLength(outcome.html, "utf8");
      if (opts.maxBytes !== undefined && bytes > opts.maxBytes) throw new Error(`${tool}: the page would be ${bytes} bytes, more than ${opts.maxBytes}; nothing written`);
      throwIfAborted(signal);
      // Right before the rename: still the same checked path in the same folder, or nothing is written.
      await samePath(tool, opts, file, path);
      const now = await stat(dirname(path));
      if (now.dev !== folder.dev || now.ino !== folder.ino) throw new Error(`${tool}: the folder of ${basename(path)} changed; nothing written`);
      // Saved by someone else (an editor) since it was read: the edit was made on the old text, so it is not written.
      const current = await stat(path);
      if (current.ino !== info.ino || current.size !== info.size || current.mtimeMs !== info.mtimeMs) {
        throw new Error(`${tool}: ${basename(path)} changed while it was being edited; nothing written, try again`);
      }
      await replaceFile(path, outcome.html, info.mode);
      return { outcome, bytes };
    },
    signal,
  );
  const out: DesignEditDetails = { ...details, path, bytes };
  let text = describe(path, outcome);
  // The file is saved whatever the linter does: its failure is reported next to the success.
  let extra: AfterWriteResult | undefined;
  try {
    extra = await opts.afterWrite?.(path, outcome.html, signal);
  } catch (err) {
    extra = { text: `The file is saved, but the check after writing failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (extra?.text) text += `\n\n${extra.text}`;
  if (extra?.details) Object.assign(out, extra.details, { path, bytes, action: details.action, selector: details.selector });
  return textResult(text, out);
}

export function createDesignEditTool(opts: DesignEditOptions): AgentTool<typeof editParams, DesignEditDetails> {
  return {
    name: DESIGN_EDIT_TOOL,
    label: "Edit drawing",
    description: "Change one element of an HTML drawing: text, attributes, inline style. The rest stays as is.",
    parameters: editParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      const selector = String(args.selector ?? "");
      const change = { text: args.text, attrs: args.attrs as Record<string, AttrValue> | undefined, style: args.style as Record<string, string | number | null> | undefined };
      return run(
        DESIGN_EDIT_TOOL,
        opts,
        args.file,
        signal,
        (html) => editElement(html, selector, change),
        (path, o) => `Edited ${trimSelector(selector)} in ${path}: ${o.preview}`,
        { action: "edit", selector: trimSelector(selector) },
      );
    },
  };
}

export function createDesignInsertTool(opts: DesignEditOptions): AgentTool<typeof insertParams, DesignEditDetails> {
  return {
    name: DESIGN_INSERT_TOOL,
    label: "Insert into drawing",
    description: "Insert HTML before, after, or as the first (prepend) or last (append) child of one element of a drawing.",
    parameters: insertParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      const selector = String(args.selector ?? "");
      const position = args.position as InsertPosition;
      const fragment = String(args.html ?? "");
      return run(
        DESIGN_INSERT_TOOL,
        opts,
        args.file,
        signal,
        (html) => insertHtml(html, selector, position, fragment),
        (path, o) => `Inserted ${position} ${trimSelector(selector)} in ${path}: ${o.preview}`,
        { action: "insert", selector: trimSelector(selector), position },
      );
    },
  };
}

export function createDesignRemoveTool(opts: DesignEditOptions): AgentTool<typeof removeParams, DesignEditDetails> {
  return {
    name: DESIGN_REMOVE_TOOL,
    label: "Remove from drawing",
    description: "Remove one element with its content from an HTML drawing.",
    parameters: removeParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      const selector = String(args.selector ?? "");
      return run(
        DESIGN_REMOVE_TOOL,
        opts,
        args.file,
        signal,
        (html) => removeElement(html, selector),
        (path, o) => `Removed ${trimSelector(selector)} from ${path}: ${o.preview}`,
        { action: "remove", selector: trimSelector(selector) },
      );
    },
  };
}

/** The three tools of a session. */
export function createDesignEditTools(opts: DesignEditOptions): AgentTool<any, DesignEditDetails>[] {
  return [createDesignEditTool(opts), createDesignInsertTool(opts), createDesignRemoveTool(opts)];
}

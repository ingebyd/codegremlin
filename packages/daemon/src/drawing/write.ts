// design_write (DES-142, SPEC «Рисование»): how a chat session (no folder, no `write`) saves a drawing. Each chat has
// its own drawings folder `<GREMLIN_HOME>/designs/<session id>`, made on the first write; the tool writes one `.html`
// file there by a plain name and returns its path, which the model passes to `design_show`. Code sessions and chips
// write with the normal `write` into their working folder.
//
// After-write hook (for the HTML linter, DES-143): `afterWrite` runs once the file is on disk, with its path and text;
// what it returns is added to the tool result (its `text` after ours, its `details` merged into ours). The session
// manager passes the same hook it runs after `write` / `edit` of an `.html` file.
import { lstat, mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { explainFileError, textResult, throwIfAborted } from "../tools/common.ts";
import { DESIGNS_DIR, designRoot } from "../design-path.ts";
import { platform } from "../platform/index.ts";

export const DESIGN_WRITE_TOOL = "design_write";
/** The folder of all chats' drawings under `GREMLIN_HOME` (one constant with the preview, `design-path.ts`). */
export const DESIGNS_DIR_NAME = DESIGNS_DIR;
/** Largest drawing, bytes of UTF-8. */
export const MAX_DESIGN_BYTES = 512 * 1024;
/** Longest file name, characters (with `.html`). */
export const MAX_DESIGN_NAME = 100;

/** What an after-write hook adds to the result: text for the model, details for the clients. */
export interface AfterWriteResult {
  text?: string;
  details?: Record<string, unknown>;
}
/** Runs after an `.html` file was written (`design_write` here; `write` / `edit` in code sessions, DES-143). */
export type HtmlAfterWrite = (path: string, html: string, signal?: AbortSignal) => Promise<AfterWriteResult | undefined> | AfterWriteResult | undefined;

/** The drawings folder of one chat session: its drawings root (`designRoot`), where `design_show` looks too. */
export function chatDesignsDir(designsDir: string, sessionId: string): string {
  return designRoot({ id: sessionId, cwd: "", chat: true }, designsDir);
}

/**
 * The file name a `name` argument becomes: `.html` is added when the name has no extension; the name is one plain file
 * name (no `/`, `\`, `..`, leading dot or control characters) ending in `.html`. Throws with the reason otherwise.
 */
export function designFileName(name: string): string {
  const n = name.trim();
  if (!n) throw new Error("design_write: `name` is empty");
  if (/[/\\]/.test(n) || n.includes("..")) throw new Error("design_write: `name` must be a plain file name, without folders or `..`");
  if (/[\u0000-\u001f\u007f:]/.test(n) || n.startsWith(".")) throw new Error("design_write: `name` has a character a file name cannot have here");
  // An extension is a last dot followed by a word without spaces, in any alphabet.
  const file = /\.[^.\s]+$/u.test(n) ? n : `${n}.html`;
  if (!/\.html$/i.test(file)) throw new Error("design_write: only `.html` files can be written");
  if (file.length > MAX_DESIGN_NAME) throw new Error(`design_write: \`name\` is longer than ${MAX_DESIGN_NAME} characters`);
  return file;
}

const params = Type.Object({
  name: Type.String({ description: "File name, e.g. `landing.html` (no folders); `.html` is added if missing" }),
  html: Type.String({ description: "The whole self-contained HTML document" }),
});

export interface DesignWriteDetails {
  path: string;
  bytes: number;
  created: boolean;
  [key: string]: unknown;
}

export interface DesignWriteOptions {
  /** The chat's drawings folder (`chatDesignsDir`), made on the first write. */
  dir: string;
  afterWrite?: HtmlAfterWrite;
  maxBytes?: number;
}

export function createDesignWriteTool(opts: DesignWriteOptions): AgentTool<typeof params, DesignWriteDetails> {
  const max = opts.maxBytes ?? MAX_DESIGN_BYTES;
  return {
    name: DESIGN_WRITE_TOOL,
    label: "Write drawing",
    description: `Save a drawing as one .html file in this chat's drawings folder (overwrites a file of the same name; at most ${Math.round(max / 1024)} KB). Returns its path for design_show.`,
    parameters: params,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const file = designFileName(String(args.name ?? ""));
      const html = String(args.html ?? "");
      const bytes = Buffer.byteLength(html, "utf8");
      if (bytes > max) throw new Error(`design_write: the HTML is ${bytes} bytes, more than ${max}; make it smaller`);
      // Owner-only folders and file (drawings come from private chats). Each folder must be a real folder, checked
      // before anything is made inside it: a symbolic link would send the write elsewhere.
      for (const d of [dirname(opts.dir), opts.dir]) {
        await mkdir(d, { recursive: d !== opts.dir, mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
        });
        const st = await lstat(d);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`design_write: ${d} is not a plain folder; nothing written`);
      }
      const path = join(opts.dir, file);
      const why = platform.paths.unusable(path);
      if (why) throw new Error(`design_write: choose another \`name\`: ${why}`);
      const created = !(await stat(path).then(
        () => true,
        () => false,
      ));
      // A temp file and a rename: a reader (the preview) never sees half a file. The temp file goes on failure.
      const temp = join(opts.dir, `.tmp-${randomBytes(6).toString("hex")}`);
      try {
        await writeFile(temp, html, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await platform.replaceFile(temp, path);
      } catch (err) {
        await unlink(temp).catch(() => {});
        explainFileError(err, file);
        throw err;
      }
      const details: DesignWriteDetails = { path, bytes, created };
      let text = `${created ? "Wrote" : "Overwrote"} ${path} (${bytes} bytes). Show it with design_show("${path}").`;
      // The file is saved whatever the hook does: its failure is reported next to the success.
      let extra: AfterWriteResult | undefined;
      try {
        extra = await opts.afterWrite?.(path, html, signal);
      } catch (err) {
        extra = { text: `The file is saved, but the check after writing failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (extra?.text) text += `\n\n${extra.text}`;
      if (extra?.details) Object.assign(details, extra.details, { path, bytes, created });
      return textResult(text, details);
    },
  };
}

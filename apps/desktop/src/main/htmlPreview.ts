// The HTML preview of the right panel (DES-144): a `.html` file the agent wrote, read from the session's drawings root
// only (its working folder; a chat's drawings folder). The path rules are the daemon's (`design-path.ts`): `..`, an
// absolute path elsewhere and a symlink that leads out are all refused. The page shows the text in a sandboxed iframe.
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolveDesignPath } from "@code-gremlin/client/node";
import { HTML_PREVIEW_MAX_BYTES, type HtmlPreviewFailure, type HtmlPreviewStat } from "../shared/api";

/** A session's drawings root; `strict`: a folder the app made, which must not be a symlink (`strictDesignRoot`). */
export type DesignRootRef = string | { root: string; strict: boolean };

/** The real path of a `.html` file inside the session's root (`resolveDesignPath` of the daemon). */
function resolveInFolder(folder: DesignRootRef | null | undefined, path: unknown) {
  if (folder && typeof folder === "object") return resolveDesignPath(folder.root, path, { strictRoot: folder.strict });
  return resolveDesignPath(folder, path);
}

/** Size and modification time of the file: the page polls it to refresh the preview when the file changes. */
export async function statHtml(folder: DesignRootRef | null | undefined, path: unknown): Promise<HtmlPreviewStat> {
  const r = await resolveInFolder(folder, path);
  if (!r.ok) return r;
  const st = await stat(r.path).catch(() => null);
  if (!st) return { ok: false, code: "missing" };
  if (!st.isFile()) return { ok: false, code: "not_html" };
  // As a read would answer: the preview compares the two to know when to read again.
  if (st.size > HTML_PREVIEW_MAX_BYTES) return { ok: false, code: "too_large", size: st.size };
  return { ok: true, path: r.path, size: st.size, mtimeMs: st.mtimeMs };
}

/** Bytes read at a time. */
const READ_CHUNK = 256 * 1024;

/** The checked text of a drawing, as main keeps it (the page gets a URL of a snapshot, never the path). */
export type HtmlText = { ok: true; path: string; size: number; mtimeMs: number; html: string } | HtmlPreviewFailure;

/**
 * The text of the file, at most `HTML_PREVIEW_MAX_BYTES`. Opened without following a last-moment symlink and without
 * waiting on a FIFO; then the opened file itself is checked to be the one at the checked path inside the root (same
 * device and inode after resolving the path again), so a folder swapped above it in the meantime is refused. The read
 * stops one byte past the limit, whatever the size said.
 */
export async function readHtml(folder: DesignRootRef | null | undefined, path: unknown): Promise<HtmlText> {
  const r = await resolveInFolder(folder, path);
  if (!r.ok) return r;
  const fh = await open(r.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!fh) return { ok: false, code: "missing" };
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, code: "not_html" };
    // The opened file is still the one the root holds at that path.
    const again = await resolveInFolder(folder, path);
    if (!again.ok) return again;
    const there = again.path === r.path ? await stat(again.path).catch(() => null) : null;
    if (!there || there.dev !== st.dev || there.ino !== st.ino) return { ok: false, code: "outside" };
    if (st.size > HTML_PREVIEW_MAX_BYTES) return { ok: false, code: "too_large", size: st.size };
    // In chunks, never past the limit plus one byte (the file may grow while it is read).
    const chunks: Buffer[] = [];
    let got = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, HTML_PREVIEW_MAX_BYTES + 1 - got));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, got);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      got += bytesRead;
      if (got > HTML_PREVIEW_MAX_BYTES) return { ok: false, code: "too_large", size: got };
    }
    return { ok: true, path: r.path, size: got, mtimeMs: st.mtimeMs, html: Buffer.concat(chunks, got).toString("utf8") };
  } catch {
    return { ok: false, code: "missing" };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

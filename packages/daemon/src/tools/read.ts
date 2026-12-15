import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { platform } from "../platform/index.ts";
import {
  MAX_OUTPUT_BYTES,
  explainFileError,
  fileOp,
  formatBytes,
  fullPathsNote,
  statFile,
  toolPath,
  textResult,
  throwIfAborted,
  truncateUtf8,
  type ToolOptions,
} from "./common.ts";

const parameters = Type.Object({
  path: Type.String({ description: "File path" }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "First line, 1-based" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max lines" })),
});

export interface ReadDetails {
  path: string;
  /** First and last line shown, 1-based. Both 0 for an empty file. */
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
}

/** One line of a file; `clipped` when only its head was kept. */
export interface FileLine {
  text: string;
  clipped: boolean;
}

/**
 * Lines of a file without their line breaks (LF or CRLF). Memory stays bounded: a line
 * longer than `maxLineBytes` is cut to its head (on a character boundary) while the rest of
 * it is skipped, so a huge single-line file does not get buffered whole. `shown`: the path as an error names it.
 */
export async function* readLines(path: string, maxLineBytes: number, shown = path): AsyncGenerator<FileLine> {
  let parts: Buffer[] = [];
  let size = 0;
  let pending = false;
  const finish = (): FileLine => {
    let buf = Buffer.concat(parts);
    parts = [];
    size = 0;
    pending = false;
    // Flagged here: backing off to a character boundary can make a cut line look short enough.
    const clipped = buf.length > maxLineBytes;
    if (clipped) {
      let end = maxLineBytes;
      while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
      buf = buf.subarray(0, end);
    } else if (buf.at(-1) === 0x0d) {
      buf = buf.subarray(0, -1);
    }
    return { text: buf.toString("utf8"), clipped };
  };
  const append = (segment: Buffer): void => {
    pending = true;
    // Keep one byte more than the cap, so a cut line is still recognised as too long.
    const room = maxLineBytes + 1 - size;
    if (room <= 0 || segment.length === 0) return;
    const kept = segment.length > room ? segment.subarray(0, room) : segment;
    parts.push(kept);
    size += kept.length;
  };
  try {
    await platform.readable(path);
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
      let from = 0;
      for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, from)) {
        append(chunk.subarray(from, nl));
        yield finish();
        from = nl + 1;
      }
      if (from < chunk.length) append(chunk.subarray(from));
    }
  } catch (err) {
    explainFileError(err, shown);
    throw err;
  }
  if (pending) yield finish();
}

export function createReadTool(opts: ToolOptions): AgentTool<typeof parameters, ReadDetails> {
  return {
    name: "read",
    label: "Read",
    description: `Read a text file. Lines are prefixed with line numbers. Use offset/limit for large files.${fullPathsNote(opts)}`,
    parameters,
    async execute(_id, { path, offset, limit }, signal) {
      throwIfAborted(signal);
      const abs = toolPath(opts, path);
      const info = await statFile(abs, path);
      if (!info) throw new Error(`File not found: ${path}`);
      if (info.isDirectory()) throw new Error(`${path} is a directory, not a file`);
      // A FIFO or device would block the read and hold the run slot.
      if (!info.isFile()) throw new Error(`${path} is not a regular file`);
      if (info.size === 0) {
        return textResult("(empty file)", { path: abs, startLine: 0, endLine: 0, totalLines: 0, truncated: false });
      }

      const start = offset ?? 1;
      const wantedLast = limit === undefined ? Infinity : start + limit - 1;

      // Stream the file: keep only the lines that fit the budget, count the rest.
      const kept: string[] = [];
      let bytes = 0;
      let full = false;
      let partialLine = false;
      let totalLines = 0;
      for await (const { text: line, clipped } of readLines(abs, MAX_OUTPUT_BYTES, path)) {
        // The scan runs to the end to count lines: stop it when the run is stopped.
        throwIfAborted(signal);
        totalLines++;
        if (full || totalLines < start || totalLines > wantedLast) continue;
        // Line number, tab, text, newline. Padding is added later and checked below.
        const size = String(totalLines).length + 1 + Buffer.byteLength(line, "utf8") + 1;
        if (bytes + size > MAX_OUTPUT_BYTES) {
          full = true;
          // A single huge first line still shows its head instead of nothing.
          if (kept.length === 0) {
            kept.push(truncateUtf8(line, MAX_OUTPUT_BYTES - String(totalLines).length - 1));
            partialLine = true;
          }
          continue;
        }
        kept.push(line);
        bytes += size;
        if (clipped) partialLine = true;
      }

      if (start > totalLines) {
        throw new Error(`offset ${start} is past the end of ${path} (${totalLines} lines)`);
      }
      const format = () => {
        const width = String(start + kept.length - 1).length;
        return kept.map((line, i) => `${String(start + i).padStart(width)}\t${line}`).join("\n");
      };
      let result = format();
      // Padding of the short line numbers can push the text past the budget.
      while (kept.length > 1 && Buffer.byteLength(result, "utf8") > MAX_OUTPUT_BYTES) {
        kept.pop();
        full = true;
        result = format();
      }
      const end = start + kept.length - 1;

      const notes: string[] = [];
      if (partialLine) notes.push(`line ${end} cut at ${formatBytes(MAX_OUTPUT_BYTES)}`);
      if (end < totalLines) {
        const prefix = full ? `truncated at ${formatBytes(MAX_OUTPUT_BYTES)}: ` : "";
        notes.push(`${prefix}showing lines ${start}-${end} of ${totalLines}, continue with offset=${end + 1}`);
      }
      if (notes.length > 0) result += `\n[${notes.join("; ")}]`;
      return textResult(result, { path: abs, startLine: start, endLine: end, totalLines, truncated: full || partialLine });
    },
  };
}

/** The most text one raw read gives (`readRawText`): a script filters it, the model never sees it whole. */
export const MAX_RAW_READ_BYTES = 1024 * 1024;
/** Largest file a ranged raw read decodes (it is read whole, so invalid UTF-8 anywhere is caught). */
const MAX_RAW_FILE_BYTES = 64 * 1024 * 1024;

/**
 * The text of a file as it is, for the `script` tool (MCP-050): no line numbers, so a script can parse it
 * and write it back. `offset`/`limit` pick lines, each with its own line ending. More than `MAX_RAW_READ_BYTES` is an
 * error rather than a cut, and so is a file that is not valid UTF-8 (decoding it would replace bytes, and
 * writing it back would change the file outside the edit), as `edit` refuses it.
 */
export async function readRawText(
  where: string | Pick<ToolOptions, "cwd" | "fullPaths">,
  path: string,
  range: { offset?: number; limit?: number } = {},
  signal?: AbortSignal,
  maxBytes = MAX_RAW_READ_BYTES,
): Promise<string> {
  throwIfAborted(signal);
  const abs = toolPath(typeof where === "string" ? { cwd: where } : where, path);
  const info = await statFile(abs, path);
  if (!info) throw new Error(`File not found: ${path}`);
  if (info.isDirectory()) throw new Error(`${path} is a directory, not a file`);
  if (!info.isFile()) throw new Error(`${path} is not a regular file`);
  const tooBig = () => new Error(`${path} is larger than ${formatBytes(maxBytes)}: read it in parts with offset and limit`);
  const whole = range.offset === undefined && range.limit === undefined;
  if (whole && info.size > maxBytes) throw tooBig();
  if (info.size > MAX_RAW_FILE_BYTES) throw new Error(`${path} is larger than ${formatBytes(MAX_RAW_FILE_BYTES)}: use bash to read parts of it`);
  await platform.readable(abs);
  const bytes = await fileOp(path, () => readFile(abs));
  throwIfAborted(signal);
  let text: string;
  try {
    // ignoreBOM keeps a leading BOM in the text, so writing it back keeps the file the same.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${path} is not valid UTF-8 text; use bash to read it`);
  }
  if (whole) return text;
  // Lines with their own endings (LF or CRLF), so a range written back changes nothing around it. The
  // boundaries are found by a scan: no array of every line of a large file for a small range.
  const start = range.offset ?? 1;
  const last = range.limit === undefined ? Number.POSITIVE_INFINITY : start - 1 + range.limit;
  let total = 0;
  let from = -1;
  let to = text.length;
  for (let pos = 0; pos < text.length; ) {
    const nl = text.indexOf("\n", pos);
    const next = nl < 0 ? text.length : nl + 1;
    total++;
    if (total === start) from = pos;
    if (total === last) to = next;
    pos = next;
  }
  if (start > total && !(start === 1 && total === 0)) throw new Error(`offset ${start} is past the end of ${path} (${total} lines)`);
  if (from < 0 || last < start) return "";
  // A cheap bound first (UTF-16 units are never more than the UTF-8 bytes), the exact one on the slice.
  if (to - from > maxBytes) throw tooBig();
  const out = text.slice(from, to);
  if (Buffer.byteLength(out, "utf8") > maxBytes) throw tooBig();
  return out;
}

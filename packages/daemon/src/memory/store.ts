// The agent's memory files (MEM-128, SPEC «Память»): `<GREMLIN_HOME>/memory/owner.md` (who the owner is, their
// preferences) and `projects.md` (one line per project: path, name, where to look). Only these two names: a file
// argument never becomes a path. Writes are atomic (temp file in the same folder, fsync, rename) and synchronous: the
// files are small, and a read-change-write never interleaves with another session's, so both keep their lines. Each
// file has a size limit.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { platform } from "../platform/index.ts";
import { gremlinHome } from "../store.ts";

export const MEMORY_FILES = ["owner.md", "projects.md"] as const;
export type MemoryFile = (typeof MEMORY_FILES)[number];

/** Longest content of each file, in characters. A write over it is refused: the model shortens the file. */
export const MEMORY_LIMITS: Record<MemoryFile, number> = { "owner.md": 8000, "projects.md": 16000 };

/** Default folder: `<GREMLIN_HOME>/memory`. */
export function defaultMemoryDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(gremlinHome(env), "memory");
}

/** `owner`, `owner.md`, `projects`, `projects.md` (any case, trimmed) name a file; anything else is not one. */
export function memoryFileOf(name: unknown): MemoryFile | undefined {
  if (typeof name !== "string") return undefined;
  const n = name.trim().toLowerCase();
  const file = (n.endsWith(".md") ? n : `${n}.md`) as MemoryFile;
  return (MEMORY_FILES as readonly string[]).includes(file) ? file : undefined;
}

/** Text as the files keep it: `\n` line ends, no trailing blank lines, one final newline (none when empty). */
export function normalizeMemory(text: string): string {
  // `trimEnd`, not `/\s+$/`: linear on a long run of spaces before text.
  const t = text.replace(/\r\n?/g, "\n").trimEnd();
  return t ? `${t}\n` : "";
}

export class MemoryError extends Error {}

/**
 * Most bytes a read takes of a file (a file edited by hand may be larger than its limit): 4 bytes per character of
 * the limit, the rest is not read.
 */
export const readLimitBytes = (file: MemoryFile) => MEMORY_LIMITS[file] * 4;

export interface MemoryWriteResult {
  file: MemoryFile;
  /** The file's content now. */
  content: string;
  /** The file's revision now (`MemoryRead.revision`). */
  revision: string;
}

/** A file as read: its text (bounded) and its revision, which changes with any change of the file. */
export interface MemoryRead {
  text: string;
  /** Inode, size and change time: a write (a new inode by `rename`) or an edit in place changes it. "" when missing. */
  revision: string;
}

export class MemoryStore {
  constructor(readonly dir: string = defaultMemoryDir()) {}

  /** Path of a memory file. Only the two known names. */
  pathOf(file: MemoryFile): string {
    if (!(MEMORY_FILES as readonly string[]).includes(file)) throw new MemoryError(`unknown memory file: ${String(file)}`);
    return join(this.dir, basename(file));
  }

  /**
   * The file's content; "" when it or the folder is missing. A link in their place is not followed (it could lead
   * anywhere): it reads as an error.
   */
  read(file: MemoryFile): string {
    return this.readWithRevision(file).text;
  }

  /** `read` with the file's revision. */
  readWithRevision(file: MemoryFile): MemoryRead {
    const missing = { text: "", revision: "" };
    const path = this.pathOf(file);
    const dir = lstatSync(this.dir, { throwIfNoEntry: false });
    if (!dir) return missing;
    if (dir.isSymbolicLink()) throw new MemoryError(`${this.dir} is a link; the memory folder must be a plain folder`);
    if (!dir.isDirectory()) throw new MemoryError(`${this.dir} is not a folder`);
    let fd: number;
    try {
      // A link in the file's place fails here (ELOOP) instead of being followed; a FIFO does not block the open.
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return missing;
      if (code === "ELOOP") throw new MemoryError(`${path} is a link; memory files must be plain files`);
      throw err;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new MemoryError(`${path} is not a file`);
      // Bounded: a huge file edited by hand does not stall the daemon.
      const buf = Buffer.alloc(Math.min(st.size, readLimitBytes(file)));
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, got);
        if (n === 0) break;
        got += n;
      }
      const head = buf.subarray(0, got).toString("utf8");
      const text = st.size > got ? `${head.replace(/\uFFFD$/, "")}\n[${file} is cut here: it is over its limit of ${MEMORY_LIMITS[file]} characters.]\n` : head;
      return { text, revision: `${st.ino}:${st.size}:${st.ctimeMs}:${st.mtimeMs}` };
    } finally {
      closeSync(fd);
    }
  }

  /** Same as `read`, "" on any error (the prompt digest must not fail a turn). */
  readOrEmpty(file: MemoryFile): string {
    try {
      return this.read(file);
    } catch (err) {
      console.warn(`[memory] cannot read ${file}:`, err instanceof Error ? err.message : err);
      return "";
    }
  }

  /** Replaces the file's content. Over the limit: `MemoryError`, the file stays as it was. */
  write(file: MemoryFile, content: string): MemoryWriteResult {
    const next = normalizeMemory(content);
    this.save(file, next);
    return { file, content: next, revision: this.readWithRevision(file).revision };
  }

  /** Adds `text` as new lines at the end of the file. */
  append(file: MemoryFile, text: string): MemoryWriteResult {
    const add = normalizeMemory(text);
    if (!add) throw new MemoryError("nothing to add: the text is empty");
    const now = this.read(file);
    const next = normalizeMemory(now ? `${now.replace(/\n+$/, "")}\n${add}` : add);
    this.save(file, next);
    return { file, content: next, revision: this.readWithRevision(file).revision };
  }

  /**
   * The line of project `path` in `projects.md` (MEM-128): added once, `- \`<path>\` <name>`, when no line starts with
   * the path in backticks yet. A path with a backtick or a control character gets none (it would break the line).
   * True when it was added.
   */
  ensureProject(path: string, name: string = basename(path) || path): boolean {
    if (!path || /[`\u0000-\u001f\u007f]/.test(path)) return false;
    const now = this.read("projects.md");
    if (projectLine(now, path) !== undefined) return false;
    const line = `- \`${path}\` ${oneLine(name)}`;
    this.save("projects.md", normalizeMemory(now ? `${now.replace(/\n+$/, "")}\n${line}` : `# Projects\n\n${line}`));
    return true;
  }

  /**
   * Replaces the description of project `path`'s line in `projects.md` (MEM-129): the line becomes
   * `- \`<path>\` <description>`, in its place; added at the end when there is none. Other lines stay as they are.
   */
  setProjectLine(path: string, description: string): MemoryWriteResult {
    if (!path || /[`\u0000-\u001f\u007f]/.test(path)) throw new MemoryError("this session has no project line");
    const mark = `\`${path}\``;
    let text = oneLine(description);
    // The model may write the whole line: its list mark and path go, the rest is the description.
    text = text.replace(/^(?:[-*+]|\d+[.)])\s+/, "");
    if (text.startsWith(mark)) text = text.slice(mark.length).trim();
    if (!text) throw new MemoryError("nothing to write: the description is empty");
    if (text.length > PROJECT_LINE_CHARS) throw new MemoryError(`the description is ${text.length} characters, over its limit of ${PROJECT_LINE_CHARS}: shorten it`);
    const line = `- ${mark} ${text}`;
    const now = this.read("projects.md");
    const lines = now ? now.replace(/\n+$/, "").split("\n") : [];
    const at = lines.findIndex((raw) => isProjectLine(raw, mark));
    if (at === -1) lines.push(...(lines.length === 0 ? ["# Projects", ""] : []), line);
    else lines[at] = line;
    const next = normalizeMemory(lines.join("\n"));
    this.save("projects.md", next);
    return { file: "projects.md", content: next, revision: this.readWithRevision("projects.md").revision };
  }

  private save(file: MemoryFile, content: string): void {
    const limit = MEMORY_LIMITS[file];
    if (content.length > limit) {
      throw new MemoryError(`${file} would be ${content.length} characters, over its limit of ${limit}: shorten it (write it whole with mode "replace")`);
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const dir = lstatSync(this.dir);
    if (dir.isSymbolicLink() || !dir.isDirectory()) throw new MemoryError(`${this.dir} is not a plain folder`);
    const path = this.pathOf(file);
    const target = lstatSync(path, { throwIfNoEntry: false });
    if (target && !target.isFile()) throw new MemoryError(`${path} is not a plain file`);
    const tmp = join(this.dir, `.${randomUUID()}.tmp`);
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        // The whole text (a short write is retried), then to disk, before it replaces the file.
        writeFileSync(fd, content, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      platform.replaceFileSync(tmp, path);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // Not made, or already renamed.
      }
      throw err;
    }
  }
}

const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();

/** Longest description of a project line written by `memory_write` mode `project`, characters. */
export const PROJECT_LINE_CHARS = 500;

/** Whether a line of `projects.md` is the one of the project with the path `mark` (in backticks). */
const isProjectLine = (raw: string, mark: string) => raw.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").startsWith(mark);

/**
 * The line of `projects.md` for `path`: the one that starts (after a list mark) with the path in backticks, trimmed;
 * undefined when none. A path named later in a line (a pointer to another project) does not count.
 */
export function projectLine(projects: string, path: string): string | undefined {
  if (!path) return undefined;
  const mark = `\`${path}\``;
  for (const raw of projects.split("\n")) {
    const line = raw.trim();
    // The path ends at the closing backtick: `/a/b` does not match a line about `/a/b-c`.
    if (isProjectLine(line, mark)) return line;
  }
  return undefined;
}

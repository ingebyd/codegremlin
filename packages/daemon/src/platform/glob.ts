// How bash matches names against a glob (WIN-254), for the permission check. Patterns are in the form of
// `Word.pattern` (permissions/shell.ts): a quoted character has a mark, so it never counts as a sign of the glob.
import { lstat, readdir, stat } from "node:fs/promises";
import { unmarkGlob } from "../permissions/shell.ts";

/** A plain list of a glob: `[abc]`, `[!a-z]`. Not `[[:alnum:]]`, `[]a]` or `[!]a]`. */
const LIST = String.raw`\[(?:[!^][^[\]\\/]+|[^!^[\]\\/][^[\]\\/]*)\]`;
const LISTS = new RegExp(LIST, "g");
const TOKENS = new RegExp(`${LIST}|[^]`, "gu");

/** Whether a word or a part of a path has a glob sign that is not quoted. */
export const hasGlob = (text: string): boolean => /[*?[]/.test(text);

/** Whether every `[` of a glob opens a plain list, which `globPart` matches as bash does. */
export const plainLists = (glob: string): boolean => !glob.replace(LISTS, "").includes("[");

/** `text` with a sign for each byte. In a part of a glob the marks of quoted characters stay; in a name they are letters. */
const bytes = (text: string, other = /[^\x00-\x7f]+/g) => text.replace(other, (s) => Buffer.from(s).toString("latin1"));
const NOT_MARKS = /[^\x00-\x7f\ue100-\ue109]+/g;

/** Whether a name fits a part of a glob (`*`, `?`, plain lists), in any case: more names than bash may take. */
export const globPart = (part: string, name: string): boolean => partMatcher(part)(name);

/** `globPart` for many names. */
function partMatcher(part: string): (name: string) => boolean {
  const asLetters = matcher(part);
  // Without a locale (an app started from Finder) bash counts bytes: `?` is half of `é`.
  const asBytes = matcher(bytes(part, NOT_MARKS));
  return (name) => asLetters(name) || asBytes(bytes(name));
}

/** One character of a name against one sign of a glob. */
type Sign = (c: string) => boolean;

function sign(token: string): Sign {
  if (token === "?") return () => true;
  if (!/^\[./su.test(token)) {
    const own = unmarkGlob(token);
    return (c) => c === own || c.toLowerCase() === own.toLowerCase();
  }
  return listSign(token);
}

/**
 * A list. Which characters a range holds is up to the language of the system: `[a-z]` takes `é` in en_US, and characters
 * the system does not tell apart (emoji) count as one. So a character past ASCII fits every list, and so does any character
 * one with a range that is not plainly of letters or digits: the name is looked at.
 */
function listSign(token: string): Sign {
  const negated = /^\[[!^]/.test(token);
  const chars = [...token.slice(negated ? 2 : 1, -1)];
  const ranges: [string, string][] = [];
  for (let i = 0; i < chars.length; i++) {
    // A quoted `-` has a mark.
    const range = chars[i + 1] === "-" && i + 2 < chars.length;
    const from = unmarkGlob(chars[i]!);
    const to = range ? unmarkGlob(chars[(i += 2)]!) : from;
    if (range && !([/[a-z]/, /[A-Z]/, /[0-9]/].some((kind) => kind.test(from) && kind.test(to)) && from <= to)) return () => true;
    ranges.push([from, to]);
  }
  const has = (c: string) => ranges.some(([from, to]) => from <= c && c <= to);
  return (c) => c > "\x7f" || (negated ? !has(c) : has(c) || has(c.toLowerCase()) || has(c.toUpperCase()));
}

/** No backtracking further than the last `*`: a long row of them takes no time that grows out of hand. */
function matcher(part: string): (name: string) => boolean {
  const signs = (part.match(TOKENS) ?? []).map((t) => (t === "*" ? "*" : sign(t)));
  return (text) => {
    // By characters: one past the first 65536 is two units of a string.
    const name = [...text];
    let s = 0;
    let star = -1;
    let from = 0;
    for (let i = 0; i < name.length; ) {
      const cur = signs[s];
      if (cur === "*") {
        star = s++;
        from = i;
      } else if (cur !== undefined && cur(name[i]!)) {
        s++;
        i++;
      } else if (star >= 0) {
        s = star + 1;
        i = ++from;
      } else return false;
    }
    return signs.slice(s).every((x) => x === "*");
  };
}

/** A glob that leads through more folders than this is not followed to its end. */
export const GLOB_FOLDERS = 20_000;

/** Counts the folders of one walk: throws past `GLOB_FOLDERS`, so a check that finds nothing ends as well. */
export function folderCount(): () => void {
  let n = 0;
  return () => {
    if (++n > GLOB_FOLDERS) throw new Error(`the glob leads through more than ${GLOB_FOLDERS} folders`);
  };
}

/** Errors that mean "nothing is there" for bash as well. */
const NOTHING = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/**
 * The files a glob matches on macOS, links followed as bash does. A part without a glob sign is looked up, not compared:
 * the disk ignores case, and `..` is a part too. `dots`: whether `.*` finds `.` and `..` (bash 3.2): nowhere, only on
 * the way to a further part, or everywhere. With a slash at the end only folders are found. Throws past `GLOB_FOLDERS`.
 */
export async function* posixGlob(dir: string, pattern: string, dots: GlobDots): AsyncGenerator<string> {
  const foldersOnly = pattern.endsWith("/");
  const enter = folderCount();
  const walk = async function* (folder: string, below: string, parts: string[]): AsyncGenerator<string> {
    const [part, ...rest] = parts;
    if (part === undefined) return;
    enter();
    const last = rest.length === 0;
    let names: string[];
    if (hasGlob(part)) {
      let found = await readdir(folder).catch((err: NodeJS.ErrnoException) => {
        if (NOTHING.has(err.code ?? "")) return null;
        throw err;
      });
      // Not a folder: no `.` and `..` in it either.
      if (found === null) return;
      if (dots === "all" || (dots === "way" && !last)) found = [...found, ".", ".."];
      // A name with a dot in front only by a pattern with one.
      const fits = partMatcher(part);
      names = found.filter((name) => (!name.startsWith(".") || part.startsWith(".")) && fits(name));
    } else {
      const name = unmarkGlob(part);
      names = (await lstat(`${folder}/${name}`).then(() => true, () => false)) ? [name] : [];
    }
    for (const name of names) {
      const found = below ? `${below}/${name}` : name;
      if (last) {
        if (!foldersOnly || (await stat(`${folder}/${name}`).then((s) => s.isDirectory(), () => false))) yield found;
      } else yield* walk(`${folder}/${name}`, found, rest);
    }
  };
  yield* walk(dir, "", pattern.split("/").filter((p) => p !== ""));
}

export type GlobDots = "none" | "way" | "all";

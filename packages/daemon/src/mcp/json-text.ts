// A JSON reader that keeps where each value starts (MCP-182): errors of the MCP servers JSON name a line. It reads
// JSON plus what pasting from READMEs and editors brings: `//` and `/* */` comments and trailing commas (JSONC, as
// VS Code's `mcp.json`). A key given twice in one object is an error (JSON.parse would keep the last silently).

/** Where a value starts: 1-based line and column. */
export interface TextPos {
  line: number;
  column: number;
}

/** Most nesting a text may have (MCP entries need a few levels): deeper fails at the bracket, before recursing on. */
const MAX_DEPTH = 32;

/** A syntax error (`key`: a key no object may have, `__proto__`): what is wrong and where. `token`: the character found (empty at the end of the text). */
export class JsonTextError extends Error {
  constructor(
    readonly reason: "syntax" | "end" | "duplicate" | "key",
    readonly pos: TextPos,
    readonly token: string,
  ) {
    super(`${reason} at ${pos.line}:${pos.column}${token ? ` (${token})` : ""}`);
    this.name = "JsonTextError";
  }
}

/** The value read, and where the value at a path (object keys and array indexes) starts. */
export interface JsonText {
  value: unknown;
  /** Where the value at `path` starts; for an object member, where its key starts. Absent path: the closest parent's. */
  at(path: readonly (string | number)[]): TextPos;
}

/** Reads `text`. Throws `JsonTextError`. */
export function readJsonText(text: string): JsonText {
  // Positions as a tree beside the value: a node per value, its children by key or index (no copies of ancestor
  // paths, so memory stays in proportion to the text, codex round 2).
  interface PosNode {
    pos: TextPos;
    kids?: Map<string | number, PosNode>;
  }
  const child = (node: PosNode, key: string | number, pos: TextPos): PosNode => {
    const kid: PosNode = { pos };
    (node.kids ??= new Map()).set(key, kid);
    return kid;
  };
  let i = 0;
  // Line starts, for positions of an offset.
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
  const posOf = (offset: number): TextPos => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - starts[lo]! + 1 };
  };
  const fail = (offset: number): never => {
    if (offset >= text.length) throw new JsonTextError("end", posOf(text.length), "");
    throw new JsonTextError("syntax", posOf(offset), String.fromCodePoint(text.codePointAt(offset)!));
  };

  const skip = () => {
    for (;;) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "﻿") i++;
      else if (ch === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) fail(text.length);
        i = end + 2;
      } else return;
    }
  };

  const readString = (): string => {
    const start = i;
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length) fail(i);
      const ch = text[i]!;
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch === "\\") {
        const e = text[i + 1];
        const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e !== undefined && e in simple) {
          out += simple[e];
          i += 2;
        } else if (e === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
          i += 6;
        } else fail(i + 1);
        continue;
      }
      // A raw line break or control character: the string was not closed on its line.
      if (ch < " ") fail(ch === "\n" || ch === "\r" ? start : i);
      out += ch;
      i++;
    }
  };

  /** Reads a value at `depth`; `node`: its position node (set by the caller: an object member's is its key's). */
  const readValue = (node: PosNode, depth: number): unknown => {
    skip();
    if (depth > MAX_DEPTH && (text[i] === "{" || text[i] === "[")) fail(i);
    const ch = text[i];
    if (ch === "{") {
      i++;
      const out: Record<string, unknown> = {};
      skip();
      if (text[i] === "}") {
        i++;
        return out;
      }
      for (;;) {
        skip();
        if (text[i] === "}") {
          // A trailing comma.
          i++;
          return out;
        }
        if (text[i] !== '"') fail(i);
        const keyStart = i;
        const key = readString();
        // An object member named so would set the prototype, not a field: never a usable key here (codex round 1).
        if (key === "__proto__") throw new JsonTextError("key", posOf(keyStart), key);
        if (Object.prototype.hasOwnProperty.call(out, key)) throw new JsonTextError("duplicate", posOf(keyStart), key);
        const kid = child(node, key, posOf(keyStart));
        skip();
        if (text[i] !== ":") fail(i);
        i++;
        // The member's position stays its key's (the line a reader looks for).
        out[key] = readValue(kid, depth + 1);
        skip();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return out;
        }
        fail(i);
      }
    }
    if (ch === "[") {
      i++;
      const out: unknown[] = [];
      for (;;) {
        skip();
        if (text[i] === "]") {
          i++;
          return out;
        }
        skip();
        out.push(readValue(child(node, out.length, posOf(i)), depth + 1));
        skip();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return out;
        }
        fail(i);
      }
    }
    if (ch === '"') return readString();
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
    if (m && m[0] !== "-") {
      i += m[0].length;
      return Number(m[0]);
    }
    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return value;
      }
    }
    return fail(i);
  };

  skip();
  const root: PosNode = { pos: posOf(i) };
  const value = readValue(root, 0);
  skip();
  if (i < text.length) fail(i);
  return {
    value,
    at(path) {
      let node = root;
      for (const key of path) {
        const kid = node.kids?.get(key);
        if (!kid) break;
        node = kid;
      }
      return node.pos;
    },
  };
}

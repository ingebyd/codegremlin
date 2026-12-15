// A small parser of the shell commands the `bash` tool gets, for the permission check (SPEC 7).
//
// It does not run anything and does not try to be a full shell: it splits a command line into the
// simple commands it would run (`&&`, `||`, `;`, `|`, `&`, newlines, subshells, `$(...)`, backticks,
// process substitution), with each word's literal value after quote removal. What it cannot know
// for sure (a variable, a substitution inside a word, arithmetic, a heredoc that runs code) marks
// the word or the command as dynamic; the caller then asks the user instead of guessing.

export interface Word {
  /** The word after quote removal; for a dynamic word, the literal parts only. */
  value: string;
  /** Contains an expansion the parser cannot evaluate (`$VAR`, `$(...)`, `{a,b}`, `~user`). */
  dynamic: boolean;
  /** Has an unquoted glob character (`*`, `?`, `[`): the shell expands it to file names. */
  glob: boolean;
  /** A glob with quoted glob characters in it (`"[id]"/*`): the word with those marked (`markGlob`). */
  pattern?: string;
}

const MARKS = /[\ue100-\ue109]/;
const GLOB_MARKS = "*?[]\\{}!^-";
/** Characters of a glob that stand for themselves, as signs no name has. */
const markGlob = (text: string, signs = /[*?[\]\\{}!]/g) => text.replace(signs, (c) => String.fromCharCode(0xe100 + GLOB_MARKS.indexOf(c)));
/** The same inside a list (`[a'-'z]`), where `^` and `-` are signs too. */
const LIST_SIGNS = /[*?[\]\\{}!^-]/g;
/** The marks back as characters, each after `before`. */
export const unmarkGlob = (text: string, before = "") => text.replace(/[\ue100-\ue109]/g, (c) => before + GLOB_MARKS[c.charCodeAt(0) - 0xe100]!);

export interface Redirect {
  /** `>`, `>>`, `<`, `<>`, `>|`, `&>`, `&>>`, `>&`, `<&`, `<<`, `<<-`, `<<<`. */
  op: string;
  /** The file it reads or writes; null for a heredoc, a here-string or a file descriptor (`2>&1`). */
  target: Word | null;
}

export interface SimpleCommand {
  /** `NAME=value` words before the command name. */
  assignments: Word[];
  words: Word[];
  redirects: Redirect[];
  /** Source text of the command, for messages. */
  text: string;
  /** Uses syntax the checker does not follow (heredoc with substitutions, arithmetic command, function). */
  complex: boolean;
  /** The operator after it: `&&`, `||`, `;`, `|`, `|&`, `&`, `;;`, a newline, or `` at the end of its list. */
  next: string;
}

export interface ParsedCommand {
  /** Every simple command in the order the shell would start them; substitutions before their command. */
  commands: SimpleCommand[];
  /** The text is not valid shell as far as the parser can tell (unclosed quote, stray `)`). */
  broken: boolean;
  /**
   * Bash may read the text in another way than this parser (WIN-248): a here-document whose end or expansions are not
   * certain, `{name}<file`, braces. Always asked about.
   */
  doubtful: boolean;
}

const META = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);
const GLOB = new Set(["*", "?", "["]);

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** The delimiter was unquoted: the body is expanded, so `$(...)` in it runs. */
  expands: boolean;
  command: SimpleCommand;
}

class Parser {
  private pos = 0;
  readonly commands: SimpleCommand[] = [];
  broken = false;
  doubtful = false;
  private heredocs: Heredoc[] = [];

  constructor(private readonly src: string) {}

  /** Parses a list of commands until the end, or until `stop` at the top level (consumed). */
  parseList(stop?: ")"): void {
    let cur = this.newCommand();
    const finish = (op = "") => {
      cur.next = op;
      if (cur.words.length > 0 || cur.assignments.length > 0 || cur.redirects.length > 0) {
        // The same object: a heredoc read later still marks this command.
        cur.text = this.src
          .slice((cur as SimpleCommand & { start: number }).start, this.pos)
          .replace(/^[\s;&|]+/, "")
          .trim();
        this.commands.push(cur);
      }
      cur = this.newCommand();
    };
    for (;;) {
      this.skipBlanks();
      if (this.pos >= this.src.length) {
        finish();
        if (stop) this.broken = true;
        return;
      }
      const ch = this.src[this.pos]!;
      if (ch === "#") {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
        continue;
      }
      if (ch === "\n") {
        finish("\n");
        this.pos++;
        this.readHeredocBodies();
        continue;
      }
      if (ch === ")") {
        finish();
        this.pos++;
        // Bash may end a here-document at the `)`, this parser reads it on the next line.
        if (this.heredocs.length > 0) this.doubtful = true;
        if (stop) return;
        this.broken = true;
        continue;
      }
      if (ch === ";" || ch === "&" || ch === "|") {
        // `&>` and `&>>` are redirections, not the background operator.
        if (ch === "&" && this.src[this.pos + 1] === ">") {
          this.parseRedirect(cur);
          continue;
        }
        const next = this.src[this.pos + 1];
        const op = (ch === "&" && next === "&") || (ch === "|" && (next === "|" || next === "&")) || (ch === ";" && next === ";") ? ch + next : ch;
        finish(op);
        this.pos += op.length;
        continue;
      }
      if (ch === "(") {
        if (cur.words.length === 0 && cur.assignments.length === 0) {
          if (this.src[this.pos + 1] === "(") {
            // `(( arithmetic ))`: no commands unless it holds a substitution.
            const end = this.src.indexOf("))", this.pos + 2);
            const body = end < 0 ? this.src.slice(this.pos + 2) : this.src.slice(this.pos + 2, end);
            cur.complex = true;
            cur.words.push({ value: "((", dynamic: true, glob: false });
            if (/\$\(|`/.test(body)) this.broken = true;
            this.pos = end < 0 ? this.src.length : end + 2;
            continue;
          }
          this.pos++;
          this.parseList(")");
          continue;
        }
        // `name()` starts a function definition.
        cur.complex = true;
        this.pos++;
        continue;
      }
      if (this.atRedirect()) {
        this.parseRedirect(cur);
        continue;
      }
      const word = this.parseWord();
      if (cur.words.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word.raw) && !word.raw.startsWith("=")) {
        cur.assignments.push(word.word);
      } else {
        cur.words.push(word.word);
      }
    }
  }

  private newCommand(): SimpleCommand {
    const cmd: SimpleCommand = { assignments: [], words: [], redirects: [], text: "", complex: false, next: "" };
    // Where its text starts; not part of the result.
    Object.defineProperty(cmd, "start", { value: this.pos, enumerable: false });
    return cmd;
  }

  private skipBlanks(): void {
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === " " || ch === "\t") this.pos++;
      else if (ch === "\\" && this.src[this.pos + 1] === "\n") this.pos += 2;
      else return;
    }
  }

  /** A redirection starts here: `[n]<`, `[n]>`, `&>`, but not a process substitution `<(`. */
  private atRedirect(): boolean {
    let i = this.pos;
    while (i < this.src.length && /[0-9]/.test(this.src[i]!)) i++;
    const ch = this.src[i];
    if (ch !== "<" && ch !== ">") return false;
    if (this.src[i + 1] === "(") return i !== this.pos ? true : false;
    return true;
  }

  private parseRedirect(cmd: SimpleCommand): void {
    while (/[0-9]/.test(this.src[this.pos] ?? "")) this.pos++;
    const ops = ["&>>", "<<<", "<<-", "&>", ">>", "<<", "<>", ">|", ">&", "<&", ">", "<"];
    const op = ops.find((o) => this.src.startsWith(o, this.pos)) ?? this.src[this.pos]!;
    this.pos += op.length;
    // Bash joins the lines first: `<<\` and `-E` on the next line are `<<-E`.
    if (this.src.startsWith("\\\n", this.pos)) this.doubtful = true;
    this.skipBlanks();
    if (this.pos >= this.src.length || META.has(this.src[this.pos]!)) {
      // `cmd >` with no file: a syntax error for the shell.
      this.broken = true;
      cmd.redirects.push({ op, target: null });
      return;
    }
    const target = this.parseWord();
    if (op === "<<" || op === "<<-") {
      if (target.word.dynamic || /[$`\n~]/.test(target.raw)) this.doubtful = true;
      this.heredocs.push({
        delimiter: target.word.value,
        stripTabs: op === "<<-",
        expands: !target.quoted,
        command: cmd,
      });
      cmd.redirects.push({ op, target: null });
      return;
    }
    // `2>&1`, `>&-`: a file descriptor, not a file.
    if (op === "<<<" && target.word.dynamic) this.doubtful = true;
    const fd = (op === ">&" || op === "<&") && /^([0-9]+|-)$/.test(target.word.value);
    cmd.redirects.push({ op, target: op === "<<<" || fd ? null : target.word });
  }

  /** Skips the bodies of the heredocs opened on the line that just ended. */
  private readHeredocBodies(): void {
    for (const h of this.heredocs.splice(0)) {
      let body = "";
      let closed = false;
      while (this.pos < this.src.length) {
        const nl = this.src.indexOf("\n", this.pos);
        const line = nl < 0 ? this.src.slice(this.pos) : this.src.slice(this.pos, nl);
        this.pos = nl < 0 ? this.src.length : nl + 1;
        if ((h.stripTabs ? line.replace(/^\t+/, "") : line) === h.delimiter) {
          closed = true;
          break;
        }
        body += `${line}\n`;
      }
      // An unquoted delimiter expands the body: a substitution there runs a command, checked too.
      if (h.expands && /\$\(|`/.test(body)) {
        h.command.complex = true;
        this.scanSubstitutions(body);
      }
      // Any other expansion (`$NAME`, `${ cmd; }`), or lines bash joins where the body may end at another one.
      if (h.expands && (/(^|[^\\])(\\\\)*(\$[A-Za-z_({[]|`)/.test(body.replace(KNOWN_HOME, "~")) || joinsMatter(body, h.delimiter))) this.doubtful = true;
      if (!closed) this.broken = true;
    }
  }

  /** One word up to an unquoted metacharacter. `raw` is its source text. */
  private parseWord(): { word: Word; raw: string; quoted: boolean } {
    const start = this.pos;
    let value = "";
    let dynamic = false;
    let glob = false;
    let quoted = false;
    let braces = false;
    /** `value` with a mark for each quoted character a glob would take for its own. */
    let pattern = "";
    /** Whether `pattern` ends inside a list. Kept as it grows: a look back for each character takes long in a long word. */
    let inList = false;
    const grow = (text: string) => {
      pattern += text;
      const end = Math.max(text.lastIndexOf("]"), text.lastIndexOf("/"));
      inList = text.lastIndexOf("[") > end || (inList && end < 0);
    };
    const quote = (text: string) => {
      if (MARKS.test(text)) this.doubtful = true;
      value += text;
      grow(markGlob(text, inList ? LIST_SIGNS : undefined));
    };
    const plain = (text: string) => {
      value += text;
      grow(text);
    };
    const src = this.src;
    while (this.pos < src.length) {
      const ch = src[this.pos]!;
      if (META.has(ch)) {
        // A process substitution `<(...)` or `>(...)` inside or at the start of a word.
        if ((ch === "<" || ch === ">") && src[this.pos + 1] === "(" && this.pos === start) {
          this.pos += 2;
          this.parseList(")");
          dynamic = true;
          continue;
        }
        break;
      }
      if (ch === "'") {
        quoted = true;
        const end = src.indexOf("'", this.pos + 1);
        if (end < 0) {
          this.broken = true;
          quote(src.slice(this.pos + 1));
          this.pos = src.length;
          break;
        }
        quote(src.slice(this.pos + 1, end));
        this.pos = end + 1;
        continue;
      }
      if (ch === '"') {
        quoted = true;
        this.pos++;
        let closed = false;
        while (this.pos < src.length) {
          const c = src[this.pos]!;
          if (c === '"') {
            closed = true;
            this.pos++;
            break;
          }
          if (c === "\\") {
            const n = src[this.pos + 1];
            if (n === "\n") this.pos += 2;
            else if (n === "$" || n === "`" || n === '"' || n === "\\") {
              quote(n);
              this.pos += 2;
            } else {
              quote(c);
              this.pos++;
            }
            continue;
          }
          if (c === "$" || c === "`") {
            if (this.parseExpansion()) dynamic = true;
            else {
              // A plain `$` (no name after it): a literal character. Before a line continuation bash
              // joins the lines first (`$\<newline>HOME` is `$HOME`): unknowable here.
              if (src[this.pos + 1] === "\\") dynamic = true;
              quote(c);
              this.pos++;
            }
            continue;
          }
          quote(c);
          this.pos++;
        }
        if (!closed) this.broken = true;
        continue;
      }
      if (ch === "\\") {
        const n = src[this.pos + 1];
        if (n === undefined) {
          this.pos++;
        } else if (n === "\n") {
          this.pos += 2;
        } else {
          quote(n);
          quoted = true;
          this.pos += 2;
        }
        continue;
      }
      if (ch === "$") {
        if (src[this.pos + 1] === "'") {
          // ANSI-C quoting: no expansion, only escapes.
          quoted = true;
          const end = findAnsiEnd(src, this.pos + 2);
          const body = src.slice(this.pos + 2, end < 0 ? src.length : end);
          // Only the plain escapes are decoded; `\x2e`, octal, `\u` and the like make the word unknowable.
          if (/\\[^nrt\\'"]/.test(body)) dynamic = true;
          quote(decodeAnsi(body));
          if (end < 0) this.broken = true;
          this.pos = end < 0 ? src.length : end + 1;
          continue;
        }
        if (src[this.pos + 1] === '"') {
          // Locale string: a plain double-quoted string for this purpose.
          this.pos++;
          continue;
        }
        if (this.parseExpansion()) dynamic = true;
        else {
          // See the quoted case: a `$` before a backslash may join the next line into an expansion.
          if (src[this.pos + 1] === "\\") dynamic = true;
          plain(ch);
          this.pos++;
        }
        continue;
      }
      if (ch === "`") {
        this.parseExpansion();
        dynamic = true;
        continue;
      }
      // `out=~/x`, `x=a:~/x`: bash may put the home folder there.
      if (ch === "~" && this.pos > start && /=$|^[A-Za-z_][A-Za-z0-9_]*=.*:$/s.test(src.slice(start, this.pos))) this.doubtful = true;
      if (GLOB.has(ch)) glob = true;
      if (ch === "{" || ch === "}") braces = true;
      if (ch === "~" && this.pos === start) {
        // Tilde expansion: `~` and `~/x` are the home folder; `~user` is someone else's.
        const rest = src.slice(this.pos + 1).match(/^[^\s/;&|()<>]*/)![0];
        if (rest !== "") dynamic = true;
        plain("\u0000HOME\u0000");
        this.pos++;
        continue;
      }
      plain(ch);
      this.pos++;
    }
    // Brace expansion `{a,b}` or `{1..3}` makes several words.
    const raw = src.slice(start, this.pos);
    if (braces && /\{[^}]*(,|\.\.)[^}]*\}/.test(raw)) dynamic = true;
    // A quoted or nested `}` hides the comma from the pattern above.
    if (braces && makesWords(raw)) this.doubtful = true;
    // `{PATH}<file` puts the number of the descriptor into PATH.
    if (braces && /^\{[A-Za-z_][^}]*\}$/.test(raw) && /[<>]/.test(src[this.pos] ?? "")) this.doubtful = true;
    return { word: { value, dynamic, glob, ...(glob && pattern !== value ? { pattern } : {}) }, raw, quoted };
  }

  /**
   * At `$` or a backtick: skips the expansion and parses any command inside it. Returns false when
   * the `$` is a plain character.
   */
  private parseExpansion(): boolean {
    const src = this.src;
    const ch = src[this.pos]!;
    if (ch === "`") {
      let i = this.pos + 1;
      let inner = "";
      while (i < src.length && src[i] !== "`") {
        if (src[i] === "\\" && (src[i + 1] === "`" || src[i + 1] === "\\" || src[i + 1] === "$")) {
          inner += src[i + 1];
          i += 2;
          continue;
        }
        inner += src[i];
        i++;
      }
      if (i >= src.length) this.broken = true;
      this.pos = Math.min(i + 1, src.length);
      this.parseNested(inner);
      return true;
    }
    const next = src[this.pos + 1];
    if (next === "(") {
      if (src[this.pos + 2] === "(") {
        // `$((arithmetic))`: a substitution in it would run, which this parser does not follow.
        const end = src.indexOf("))", this.pos + 3);
        const body = end < 0 ? src.slice(this.pos + 3) : src.slice(this.pos + 3, end);
        if (/\$\(|`/.test(body)) this.broken = true;
        this.pos = end < 0 ? src.length : end + 2;
        return true;
      }
      this.pos += 2;
      this.parseList(")");
      return true;
    }
    if (next === "{") {
      let depth = 0;
      let i = this.pos + 1;
      for (; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}" && --depth === 0) break;
      }
      const body = src.slice(this.pos + 2, i);
      if (/\$\(|`/.test(body)) this.broken = true;
      if (i >= src.length) this.broken = true;
      this.pos = Math.min(i + 1, src.length);
      return true;
    }
    if (next === "[") {
      // `$[...]`: old-style arithmetic, like `$((...))`. Its body is not lexed as words (bash reads its
      // quotes differently): a substitution, a quote or an unclosed bracket in it makes the command broken.
      let depth = 0;
      let i = this.pos + 1;
      for (; i < src.length; i++) {
        if (src[i] === "[") depth++;
        else if (src[i] === "]" && --depth === 0) break;
      }
      const body = src.slice(this.pos + 2, i);
      if (i >= src.length || /\$\(|`|['"\\]/.test(body)) this.broken = true;
      this.pos = Math.min(i + 1, src.length);
      return true;
    }
    const name = src.slice(this.pos + 1).match(/^([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/);
    if (!name) return false;
    this.pos += 1 + name[0].length;
    return true;
  }

  /** The commands of every `$(...)` and backtick substitution in `text` (an expanding heredoc body). */
  private scanSubstitutions(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch !== "$" && ch !== "`") continue;
      if (ch === "$" && text[i + 1] !== "(") continue;
      const p = new Parser(text);
      p.pos = i;
      p.parseExpansion();
      this.commands.push(...p.commands);
      if (p.broken) this.broken = true;
      if (p.doubtful) this.doubtful = true;
      i = p.pos - 1;
    }
  }

  private parseNested(text: string): void {
    const p = new Parser(text);
    p.parseList();
    this.commands.push(...p.commands);
    if (p.broken) this.broken = true;
    if (p.doubtful) this.doubtful = true;
  }
}

/** `$HOME`, `${HOME}`: what it holds is known, as in a word. */
const KNOWN_HOME = /(?<!\\)\$(HOME(?![A-Za-z0-9_])|\{HOME\})/g;

/** Whether a line of an expanding here-document, joined to the next after a `\`, makes a delimiter, hides one, or makes an expansion. */
function joinsMatter(body: string, delimiter: string): boolean {
  const goesOn = (line: string) => /(^|[^\\])(\\\\)*\\$/.test(line);
  const lines = body.split("\n").slice(0, -1);
  for (let i = 0; i < lines.length; i++) {
    if (!goesOn(lines[i]!)) continue;
    let joined = "";
    for (; i < lines.length && goesOn(lines[i]!); i++) joined += lines[i]!.slice(0, -1);
    // The line of the delimiter itself would be joined.
    if (i === lines.length) return true;
    joined += lines[i]!;
    if (joined.replace(/^\t+/, "") === delimiter || /\$[A-Za-z_({[]/.test(joined)) return true;
  }
  return false;
}

/** Whether a word has a `{..,..}` or `{a..b}` the shell makes several words of; quoted parts do not count. */
function makesWords(raw: string): boolean {
  let depth = 0;
  let apart = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\") i++;
    else if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return true;
      i = end;
    } else if (ch === '"') {
      for (i++; i < raw.length && raw[i] !== '"'; i++) if (raw[i] === "\\") i++;
    } else if (ch === "{") depth++;
    else if (ch === "}") {
      if (apart) return true;
      if (depth > 0) depth--;
    } else if (depth > 0 && (ch === "," || (ch === "." && raw[i + 1] === "."))) apart = true;
  }
  return false;
}

function findAnsiEnd(src: string, from: number): number {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "'") return i;
  }
  return -1;
}

function decodeAnsi(s: string): string {
  return s.replace(/\\(.)/g, (_m, c: string) => ({ n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' })[c] ?? `\\${c}`);
}

/** Marker for an unquoted leading `~` in `Word.value`; `expandHome` puts the home folder there. */
export const HOME_MARK = "\u0000HOME\u0000";

/** `Word.value` with the home folder in place of a leading `~`. */
export function expandHome(value: string, home: string): string {
  return value.startsWith(HOME_MARK) ? home + value.slice(HOME_MARK.length) : value;
}

/** Splits a command line into the simple commands it runs. */
export function parseShell(text: string): ParsedCommand {
  const p = new Parser(text);
  // The marks of `markGlob` in the text itself would be taken for quoted characters.
  if (MARKS.test(text)) p.doubtful = true;
  p.parseList();
  return { commands: p.commands, broken: p.broken, doubtful: p.doubtful };
}

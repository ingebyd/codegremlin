// Step groups of the transcript (POLISH-087): tool calls and reasoning blocks in a row, between two texts of
// the model (or up to the turn's end), shown as one block. While the steps run the block is one line with the
// current step; once they end, a collapsed summary with counts by kind that opens the rows as they were.
// Pure functions: the view draws what they give.
import { MCP_DESCRIBE, MCP_SEARCH, SCRIPT, type ToolCallView, type TranscriptItem } from "./model";
import { below, pathParts, trimFolder, windowsPaths, withTilde } from "@/paths";

/** An item a step group holds. */
export type StepItem = Extract<TranscriptItem, { kind: "tool" | "script" | "thinking" }>;

/** A step group in the place of its steps. `live`: its steps still run (the current one is the last). */
export interface StepGroupItem {
  kind: "steps";
  key: string;
  steps: readonly StepItem[];
  live: boolean;
  /** Where the group's open state is kept for the window's life: the session and the group. */
  stateKey: string;
  /** The summary's counts, in order, without zeros. */
  counts: readonly StepCount[];
}

export type ShownItem = TranscriptItem | StepGroupItem;

export interface GroupOptions {
  /** The session's id (the open state is kept per session). */
  sessionId: string;
  /** A turn is under way: the steps at its end are still going. */
  busy: boolean;
  /** The session's folder (`cwd`): paths in it are shown relative to it. */
  folder?: string | null;
  /** The user's home folder: other paths under it start with `~`. */
  home?: string | null;
}

/** A step: a tool call (a start_task's is the chips table already) or a script without a pending card, or reasoning. */
function isStep(item: TranscriptItem): item is StepItem {
  if (item.kind === "thinking") return true;
  if (item.kind === "tool") return true;
  // A script waiting for the user's answer to one of its calls shows its card: it stays a block of its own.
  return item.kind === "script" && item.permission === undefined;
}

/** What may follow the steps that still run: the next reply has not said anything yet. */
function stillGoing(item: TranscriptItem): boolean {
  // The live plan card sits under the turn's last reply (CHAT-098): the steps before it still run.
  if (item.kind === "plan") return item.live;
  // A message the model has not read yet (POLISH-121), or the line about a refused removal of one (POLISH-244), comes
  // after the reply under way: the reply still goes on.
  return (item.kind === "text" && item.live && !item.text.trim()) || item.kind === "parentNote" || item.kind === "compacting" || item.kind === "waiting" || item.kind === "waitingRemoveNotice" || item.kind === "modelLoad";
}

/** A step under way: a running call or reasoning still streamed. */
function running(step: StepItem): boolean {
  return step.kind === "thinking" ? step.live : step.call.status === "running" && !step.call.interrupted;
}

/**
 * Items with every run of steps replaced by a step group. A text between steps splits them, but an empty text
 * of a reply still streamed does not (the reply has said nothing yet). `prev` keeps the groups that did not
 * change, so their rows skip rendering.
 */
export function groupSteps(items: readonly TranscriptItem[], options: GroupOptions, prev: readonly ShownItem[] = []): ShownItem[] {
  const old = new Map<string, ShownItem>();
  for (const it of prev) if (it.kind === "steps") old.set(it.key, it);
  const out: ShownItem[] = [];
  let run: StepItem[] = [];
  let pending: TranscriptItem[] = [];
  const folder = options.folder ?? null;
  const home = options.home ?? null;
  // Where the tail of items that do not end the steps begins: a group closed there may still be going.
  let tail = items.length;
  while (tail > 0 && stillGoing(items[tail - 1]!)) tail--;
  /** Closes the run before `index`; true when the group is live. */
  const close = (index: number): boolean => {
    if (run.length === 0) return false;
    // Only a group nothing has followed yet runs: reasoning still streamed while the answer's text already
    // comes is over.
    // A call still running is live wherever it is (a chips table may follow it: a reply's calls run in order).
    const live = (index >= tail && (options.busy || run.some(running))) || run.some((s) => s.kind !== "thinking" && running(s));
    const steps = run.map((s) => shortened(s, folder, home));
    const key = `steps-${run[0]!.key}`;
    const was = old.get(key);
    const group: StepGroupItem =
      was?.kind === "steps" && was.live === live && was.steps.length === steps.length && was.steps.every((x, i) => x === steps[i])
        ? was
        : { kind: "steps", key, steps, live, stateKey: `${options.sessionId}:${key}`, counts: stepCounts(steps, folder, home) };
    out.push(group);
    run = [];
    return live;
  };
  items.forEach((item, i) => {
    if (isStep(item)) {
      // An empty live text sat between steps: it was nothing, the run goes on.
      pending = [];
      run.push(item);
      return;
    }
    if (run.length > 0 && item.kind === "text" && item.live && !item.text.trim()) {
      pending.push(item);
      return;
    }
    // The empty text of a reply that streams after running steps: the group's line stands for it.
    if (!close(i - pending.length)) out.push(...pending);
    out.push(item);
    pending = [];
  });
  if (!close(items.length - pending.length)) out.push(...pending);
  return out;
}

/** Kinds of steps the summary counts, in its order. */
export type StepKind = "read" | "edit" | "bash" | "script" | "mcp" | "tool" | "thinking";

const ORDER: readonly StepKind[] = ["read", "edit", "bash", "script", "mcp", "tool", "thinking"];

export function stepKind(step: StepItem): StepKind {
  if (step.kind === "thinking") return "thinking";
  if (step.kind === "script") return "script";
  const call = step.call;
  if (call.mcp || call.name === MCP_SEARCH || call.name === MCP_DESCRIBE) return "mcp";
  switch (call.name) {
    case "read":
      return "read";
    case "edit":
    case "write":
      return "edit";
    case "bash":
      return "bash";
    case SCRIPT:
      return "script";
    default:
      return "tool";
  }
}

export interface StepCount {
  kind: StepKind;
  count: number;
}

/**
 * The summary's counts, in order, without zeros. Files read or changed count once each, whatever form of the
 * path names them (relative or absolute in the session's folder).
 */
export function stepCounts(steps: readonly StepItem[], folder: string | null = null, home: string | null = null): StepCount[] {
  const counts = new Map<StepKind, number>();
  const files = { read: new Set<string>(), edit: new Set<string>() };
  for (const step of steps) {
    const kind = stepKind(step);
    if ((kind === "read" || kind === "edit") && step.kind === "tool") {
      files[kind].add(shortPath(step.call.subjectArg.text, folder, home).replace(/^\.\//, ""));
      counts.set(kind, files[kind].size);
    } else counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return ORDER.flatMap((kind) => (counts.has(kind) ? [{ kind, count: counts.get(kind)! }] : []));
}

/**
 * Steps that failed (a stop's cut is «прерван», not a failure). A script that caught the failure of one of its
 * calls counts too: that call's row is hidden in the group.
 */
export function failedSteps(steps: readonly StepItem[]): number {
  return steps.filter((s) => {
    if (s.kind === "thinking" || s.call.interrupted) return false;
    return s.call.status === "error" || (s.kind === "script" && s.calls.some((c) => c.status === "error"));
  }).length;
}

/**
 * The step the group's line names: the first still running (a reply's calls run one after another). None when
 * every step ended and the model works on its next reply.
 */
export function currentStep(steps: readonly StepItem[]): StepItem | undefined {
  return steps.find(running);
}

/**
 * `path` as the rows show it: relative to the session's folder when it is in it («.» for the folder itself),
 * else with `~` for the home folder, else as it is. A relative path is relative to the folder already.
 */
export function shortPath(path: string, folder: string | null, home: string | null): string {
  const rest = below(path, folder);
  if (rest !== null) return rest.slice(1) || ".";
  return withTilde(path, home);
}

/** Where a path in a command starts: the command's start, a space, a quote, `=` or a shell sign. */
const START = `(?<=^|[\\s'"\`=:;(|&<>])`;

/** Characters that end a path in a command. */
const END = `$|[\\s'"\`;)|&<>]`;

/**
 * The folder's and the home's paths in a command shortened the same way: `/folder/src/a.ts` is `src/a.ts`,
 * the folder itself `.`, `/home/x` is `~/x`. A path ends at a space, a quote or a shell sign.
 */
export function shortPathsIn(text: string, folder: string | null, home: string | null): string {
  let out = text;
  const win = windowsPaths();
  const slash = win ? "[\\\\/]" : "/";
  const flags = win ? "gi" : "g";
  /** The folder as a command may spell it: either slash on Windows. */
  const spelled = (path: string | null) => {
    if (!path || pathParts(path, win).length === 0) return null;
    return win ? trimFolder(path, win).split(/[\\/]/).map(escape).join(slash) : escape(trimFolder(path, win));
  };
  const base = spelled(folder);
  if (base) {
    out = out.replace(new RegExp(`${START}${base}${slash}(?!${END})`, flags), "");
    out = out.replace(new RegExp(`${START}${base}${slash}?(?=${END})`, flags), ".");
  }
  const h = spelled(home);
  if (h) out = out.replace(new RegExp(`${START}${h}(?=${slash}|${END})`, flags), "~");
  return out;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PATH_TOOLS = new Set(["read", "write", "edit"]);
const short = new WeakMap<StepItem, { folder: string | null; home: string | null; item: StepItem }>();

/** A step with its row's paths shortened (the expanded part keeps the whole argument). Cached per item. */
function shortened(step: StepItem, folder: string | null, home: string | null): StepItem {
  if (step.kind !== "tool" || step.call.mcp) return step;
  const hit = short.get(step);
  if (hit && hit.folder === folder && hit.home === home) return hit.item;
  const subject = shortSubject(step.call, folder, home);
  const { call } = step;
  // A command whose paths were shortened keeps the one it ran in the opened row (the short line may name
  // another file, `cd /tmp && cat /folder/a` reads as `cat a`).
  const keep = call.name === "bash" && !call.details.some((d) => d.name === call.subjectArg.name);
  const item = subject === call.subject ? step : { ...step, call: { ...call, subject, ...(keep ? { details: [call.subjectArg, ...call.details] } : {}) } };
  short.set(step, { folder, home, item });
  return item;
}

function shortSubject(call: ToolCallView, folder: string | null, home: string | null): string {
  if (PATH_TOOLS.has(call.name)) {
    const path = call.subjectArg.text;
    if (path && call.subject.startsWith(path)) return shortPath(path, folder, home) + call.subject.slice(path.length);
    return call.subject;
  }
  if (call.name === "bash") return shortPathsIn(call.subject, folder, home);
  return call.subject;
}

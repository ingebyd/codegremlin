// Session tree model (DESIGN-SPEC 3.2): project (the folder the user picked) -> root sessions ->
// chips (sessions with a parent, one level deep, SPEC 5.2). Sessions without a folder (POLISH-078) share
// one group of their own, «Без папки».
import type { SessionMeta } from "@code-gremlin/client";
import { folderKey, lastPart, trimFolder, withTilde } from "@/paths";

export interface ProjectGroup {
  /** `repoRoot` of its sessions without a trailing slash: one project is one `folderKey` of it. `SCRATCH_GROUP` for the sessions without a folder. */
  root: string;
  /** Folder name, «code-gremlin». Empty for the sessions without a folder: the row says «Без папки». */
  name: string;
  /** Where the folder lives, home as «~»: «~/dev». Empty for the sessions without a folder. */
  location: string;
  /** The group of the sessions without a folder (POLISH-078). */
  scratch?: true;
  /** Root sessions, by creation time. */
  sessions: SessionMeta[];
  /** Chips of each root session of the project by its id, by creation time; absent = no chips. */
  chips: ReadonlyMap<string, readonly SessionMeta[]>;
}

/** Splits a full path into its parent and its last segment, ignoring a trailing slash. */
export function splitPath(path: string): { parent: string; name: string } {
  const trimmed = trimFolder(path);
  const name = lastPart(trimmed);
  const parent = trimmed.slice(0, trimmed.length - name.length);
  if (!parent) return { parent: "", name: trimmed };
  return { parent: trimFolder(parent), name };
}

/** `path` with the home folder written as «~» (only a whole leading segment). */
export function tildify(path: string, home: string | undefined): string {
  return withTilde(path, home);
}

/** Key of the group of the sessions without a folder: not a path, so no project can have it. */
export const SCRATCH_GROUP = "scratch:";

const byName = (a: ProjectGroup, b: ProjectGroup) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root);

/** A project group while it is being filled: its chip lists are still open for writes. */
type Building = Omit<ProjectGroup, "chips"> & { chips: Map<string, SessionMeta[]> };

const byCreation = (a: SessionMeta, b: SessionMeta) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/**
 * Groups root sessions by project (docs/prd/gui.md, Decisions): projects in the order the user
 * dragged them (`order`, repoRoot paths), the ones not in it after them by name (the sessions without a
 * folder last, in their own group `SCRATCH_GROUP`); sessions of a
 * project by creation time. Chips go under their parent, in the parent's project. A chip whose
 * parent is not in the list (not loaded, or gone) is shown as a root session of its own project,
 * so it can still be opened.
 */
export function groupProjects(sessions: readonly SessionMeta[], home: string | undefined, order: readonly string[] = []): ProjectGroup[] {
  const groups = new Map<string, Building>();
  const roots = new Map<string, Building>();
  const group = (session: SessionMeta) => {
    const key = session.scratch ? SCRATCH_GROUP : folderKey(session.repoRoot);
    let g = groups.get(key);
    if (!g) {
      if (session.scratch) {
        g = { root: key, name: "", location: "", scratch: true, sessions: [], chips: new Map() };
      } else {
        const root = trimFolder(session.repoRoot);
        const { parent, name } = splitPath(root);
        g = { root, name, location: tildify(parent, home), sessions: [], chips: new Map() };
      }
      groups.set(key, g);
    }
    return g;
  };
  const ids = new Set(sessions.map((s) => s.id));
  const isRoot = (s: SessionMeta) => s.parentId === null || !ids.has(s.parentId) || s.parentId === s.id;
  for (const s of sessions) {
    if (!isRoot(s)) continue;
    const g = group(s);
    g.sessions.push(s);
    roots.set(s.id, g);
  }
  for (const s of sessions) {
    if (isRoot(s)) continue;
    const g = roots.get(s.parentId!);
    if (!g) {
      // The parent is itself a chip (nesting is one level, SPEC 5.2): keep the row reachable.
      const own = group(s);
      own.sessions.push(s);
      continue;
    }
    const list = g.chips.get(s.parentId!);
    if (list) list.push(s);
    else g.chips.set(s.parentId!, [s]);
  }
  for (const g of groups.values()) {
    g.sessions.sort(byCreation);
    for (const list of g.chips.values()) list.sort(byCreation);
  }
  const rank = new Map<string, number>();
  order.forEach((root, i) => {
    const key = folderKey(root);
    if (!rank.has(key)) rank.set(key, i);
  });
  const placed = [...groups.values()].filter((g) => rank.has(folderKey(g.root))).sort((a, b) => rank.get(folderKey(a.root))! - rank.get(folderKey(b.root))!);
  // The sessions without a folder after the projects, unless the user dragged them elsewhere.
  const rest = [...groups.values()].filter((g) => !rank.has(folderKey(g.root))).sort((a, b) => Number(!!a.scratch) - Number(!!b.scratch) || byName(a, b));
  return [...placed, ...rest];
}

/**
 * The saved order after dragging `root` to position `to` among the shown projects (`shown`, their
 * current order). Projects saved earlier but not shown now keep their places after the shown ones.
 */
export function moveProject(shown: readonly string[], saved: readonly string[], root: string, to: number): string[] {
  const without = shown.filter((r) => r !== root);
  const at = Math.max(0, Math.min(to, without.length));
  const next = [...without.slice(0, at), root, ...without.slice(at)];
  return [...next, ...saved.filter((r) => !next.some((n) => folderKey(n) === folderKey(r)))];
}

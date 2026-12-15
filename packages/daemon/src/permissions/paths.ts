// Where a path really leads, for the "outside the session's worktree" check (SPEC 7). The rules are the system's own
// (platform/posix-paths.ts, platform/windows-paths.ts).
import { platform } from "../platform/index.ts";

const { paths } = platform;

/**
 * The physical path of absolute `path`: every symlink followed, case as the filesystem has it, the part that does not
 * exist yet appended as text. Throws when nobody can tell where it leads.
 */
export const physicalPath = (path: string): Promise<string> => paths.physical(path);

/** The physical path of `path` when it is inside git metadata (`.git`), else null. */
export const gitMetadataPath = (path: string, cwd: string): Promise<string | null> => paths.gitMetadata(path, cwd);

/**
 * The physical path of `path` when it leads outside `root` or nobody can tell, else null. Relative paths are joined to
 * `cwd`. `/dev/null` and the like never count.
 */
export const outsidePath = (path: string, cwd: string, root: string): Promise<string | null> => paths.outside(path, cwd, root);

/**
 * The path of `path` when it is one of `roots` (physical paths) or inside one, else null: a chat's protected places
 * (POLISH-222). `ancestors`: a folder that holds a protected place counts too (a command may walk into it: `tar ~`).
 */
export const protectedPath = (path: string, cwd: string, roots: readonly string[], ancestors = false): Promise<string | null> =>
  paths.protectedPlace(path, cwd, roots, ancestors);

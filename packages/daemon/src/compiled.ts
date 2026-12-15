/**
 * Whether the module at `url` runs inside the daemon compiled into one executable (`bun build --compile`,
 * scripts/compile.ts): Bun serves such modules from a virtual folder, `/$bunfs/` on macOS and `B:\~BUN\` on Windows.
 */
export function isCompiled(url: string): boolean {
  return /^file:\/\/\/(\$bunfs|[A-Za-z]:\/(~|%7E)BUN)\//.test(url);
}

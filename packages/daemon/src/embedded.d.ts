// Files the daemon imports with `with { type: "text" }` or `with { type: "file" }` (Bun): the prompt
// templates as their text, the QuickJS `.wasm` as a path. Embedded in the compiled executable.
declare module "*.md" {
  const text: string;
  export default text;
}

declare module "@jitl/quickjs-wasmfile-release-sync/wasm" {
  const path: string;
  export default path;
}

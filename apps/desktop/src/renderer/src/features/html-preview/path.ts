/** The last part of a path: «index.html» of «site/index.html». */
export function fileName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

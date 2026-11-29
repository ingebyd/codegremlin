// Helpers of the composer's popovers and paths. The model list's data is `catalog.ts` (CONN-040).
import { useEffect, type RefObject } from "react";

/** Closes a popover on a pointer press outside `ref` (and outside `except`, the button that toggles it). */
export function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void, except?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || except?.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, ref, onClose, except]);
}

/** The user's home directory (preload, GUI-012), for `~/…` paths; null outside Electron. */
export function homeDir(): string | null {
  return window.agent?.homeDir || null;
}

/** `~/dev/Code-Gremlin` for a path under the home directory. */
export function tildePath(path: string, home: string | null): string {
  if (!home) return path;
  const h = home.replace(/\/+$/, "");
  if (path === h) return "~";
  return path.startsWith(`${h}/`) ? `~${path.slice(h.length)}` : path;
}

/** Last part of a path: the project name. */
export function folderName(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || path;
}

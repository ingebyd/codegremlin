// What Enter does in a composer (DESIGN-SPEC 7.2): ↵ sends, ⌘↵ queues (or starts, on screen 4),
// ⇧↵ and ⌥↵ add a line. Enter that ends an IME composition is left alone.
import type { KeyboardEvent } from "react";

export type EnterAction = "send" | "queue";

export function enterAction(e: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey" | "nativeEvent">): EnterAction | null {
  if (e.key !== "Enter" || e.shiftKey || e.altKey) return null;
  if ((e.nativeEvent as globalThis.KeyboardEvent).isComposing) return null;
  return e.metaKey || e.ctrlKey ? "queue" : "send";
}

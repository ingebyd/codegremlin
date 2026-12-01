// Overlays over the whole window (BRW-154): a native view (the built-in browser's page) is drawn above the app page,
// so it hides while a dialog with its scrim is open. `Dialog` counts itself here.
import { useEffect } from "react";
import { create } from "zustand";

export const useOverlayStore = create<{ count: number }>(() => ({ count: 0 }));

/** Counts the calling component as an open overlay while it is mounted. */
export function useOverlay(): void {
  useEffect(() => {
    useOverlayStore.setState((s) => ({ count: s.count + 1 }));
    return () => useOverlayStore.setState((s) => ({ count: Math.max(0, s.count - 1) }));
  }, []);
}

/** Whether an overlay is open over the window. */
export const useOverlayOpen = () => useOverlayStore((s) => s.count > 0);

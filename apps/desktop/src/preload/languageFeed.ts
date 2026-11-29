// The system's languages for the window (POLISH-075, POLISH-076): main's list when the page loaded, and the
// changes macOS reports after it. The preload subscribes before it reads the list, so a change that arrives
// while the renderer bundle still loads is kept and handed to the first listener, not lost.

export interface LanguageFeed {
  /** The list when the page loaded. */
  initial: string[];
  /** Adds a listener; a change seen before it subscribed is handed to it at once. Returns the unsubscribe. */
  subscribe(listener: (languages: string[]) => void): () => void;
}

/**
 * `listen` subscribes to main's change messages (for the page's whole life); `read` asks main for the list
 * now. Listening starts first, so no change falls between the two.
 */
export function languageFeed(listen: (onChange: (languages: string[]) => void) => void, read: () => string[]): LanguageFeed {
  const listeners = new Set<(languages: string[]) => void>();
  let changed: string[] | null = null;
  listen((languages) => {
    changed = languages;
    for (const l of listeners) l(languages);
  });
  const initial = read();
  return {
    initial,
    subscribe(listener) {
      listeners.add(listener);
      if (changed) listener(changed);
      return () => listeners.delete(listener);
    },
  };
}

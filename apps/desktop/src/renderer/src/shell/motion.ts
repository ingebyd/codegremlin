// Layout motion of the window (GUI-017): the sidebar folds and the chat card slides as CSS
// transitions. Something placed from a moving element's position waits for them to end.

/**
 * Runs `fn` once the CSS transitions under way in the document have ended: at once when there are
 * none (or the engine has no Web Animations, as in tests). Only transitions count: they always
 * end, while a CSS animation may loop forever (a status sign).
 */
export function whenLayoutSettles(fn: () => void): void {
  const running =
    typeof document.getAnimations === "function" && typeof CSSTransition !== "undefined"
      ? document.getAnimations().filter((a) => a instanceof CSSTransition && a.playState !== "finished" && a.playState !== "idle")
      : [];
  if (running.length === 0) {
    fn();
    return;
  }
  void Promise.all(running.map((a) => a.finished.catch(() => undefined))).then(() => whenLayoutSettles(fn));
}

/** The same after the next frame, when transitions started by the last render are under way. */
export function afterNextFrameSettles(fn: () => void): void {
  if (typeof requestAnimationFrame !== "function") return whenLayoutSettles(fn);
  requestAnimationFrame(() => whenLayoutSettles(fn));
}

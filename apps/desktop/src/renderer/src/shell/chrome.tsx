import { createContext, useContext } from "react";
import s from "./TrafficLights.module.css";

/**
 * How the window frame is drawn. In the app macOS draws the frame and the traffic lights
 * (`titleBarStyle: hiddenInset`), and the page only leaves room for them. The stand draws both
 * itself, so a capture of the page matches the design previews, which include the frame.
 */
export type ChromeMode = "native" | "simulated";

export const ChromeContext = createContext<ChromeMode>("native");

export const useChrome = () => useContext(ChromeContext);

/**
 * The 52x12 room the traffic lights take in a row (three 12px circles, gap 8). Always empty: the
 * lights stay at one point of the window whatever the sidebar does (GUI-017), and the rows that
 * hold this room are laid out so it falls under them.
 */
export function TrafficLights() {
  return <div className={s.lights} aria-hidden />;
}

/**
 * The traffic lights themselves, at their fixed point of the window (`TRAFFIC_LIGHTS` in
 * src/main/platform.ts). Native in the app, so this draws them only in the stand, above everything
 * the page shows, as macOS does.
 */
export function WindowLights() {
  if (useChrome() !== "simulated") return null;
  return (
    <div className={`${s.lights} ${s.window}`} aria-hidden>
      <span className={`${s.light} ${s.close}`} />
      <span className={`${s.light} ${s.min}`} />
      <span className={`${s.light} ${s.max}`} />
    </div>
  );
}

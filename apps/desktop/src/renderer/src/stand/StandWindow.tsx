import { useEffect, type ReactNode } from "react";
import { ChromeContext } from "@/shell/chrome";
import s from "./StandWindow.module.css";

/** The design's window frame around a screen: 1440x900, radius 12, stroke, traffic lights drawn. */
export function StandWindow({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.documentElement.dataset.standWindow = "";
    return () => {
      delete document.documentElement.dataset.standWindow;
    };
  }, []);
  return (
    <div className={s.page}>
      <div className={s.frame} data-stroke="line-strong">
        <div className={s.clip}>
          <ChromeContext.Provider value="simulated">{children}</ChromeContext.Provider>
        </div>
      </div>
    </div>
  );
}

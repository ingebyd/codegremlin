// The card of the settings (screen 5, «Settings»): card fill, radius 14, stroke line; the section scrolls in it.
import type { ReactNode } from "react";
import s from "./SettingsCard.module.css";

export function SettingsCard({ children, offline }: { children: ReactNode; offline?: boolean }) {
  return (
    <section className={s.card} data-stroke="line">
      <div className={s.scroll} data-offline={offline || undefined}>
        {children}
      </div>
    </section>
  );
}

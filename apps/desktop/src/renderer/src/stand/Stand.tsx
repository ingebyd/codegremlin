// The stand: `#/stand` lists the screens, `#/stand/<id>` renders one in the simulated window.
// Text is Russian like the design, whatever the system language, so captures match the previews.
import { useEffect, useMemo } from "react";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "@/i18n";
import { StandWindow } from "./StandWindow";
import { screens } from "./screens";
import type { StandManifestEntry } from "./types";
import s from "./Stand.module.css";

const manifest: StandManifestEntry[] = screens.map(({ render: _render, ...meta }) => meta);

/** Marks the page ready for a capture once fonts are loaded and two frames are painted. */
function useReadyMark(key: string) {
  useEffect(() => {
    delete document.body.dataset.standReady;
    let cancelled = false;
    void document.fonts.ready.then(() =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!cancelled) document.body.dataset.standReady = key;
        }),
      ),
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
}

export function Stand({ path }: { path: string }) {
  const i18n = useMemo(() => createI18n("ru"), []);
  window.__stand = { screens: manifest };
  const id = path.replace(/^\//, "").split("?")[0] ?? "";
  const screen = screens.find((x) => x.id === id);
  useReadyMark(screen?.id ?? "index");
  return (
    <I18nextProvider i18n={i18n}>
      {screen ? (
        <StandWindow key={screen.id}>{screen.render()}</StandWindow>
      ) : (
        <div className={s.index}>
          <h1>Стенд</h1>
          <ul className={s.list}>
            {screens.map((x) => (
              <li key={x.id}>
                <a href={`#/stand/${x.id}`}>{x.title}</a>
                <span className={s.meta}>
                  {x.task}
                  {x.preview ? ` · ${x.preview}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </I18nextProvider>
  );
}

// The «Терминал» tab of the right panel (PANEL-094, DESIGN-SPEC 8.3, screens 23): the shell tabs (`zsh · s_7f3a`,
// «+» opens another), the open shell's screen, and the line at the bottom saying the agent does not see this
// shell. The first shell opens by itself the first time the tab shows for a session.
import { useEffect, useRef } from "react";
import { Plus, SquareTerminal, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "@code-gremlin/client";
import { Icon } from "@/ui";
import { terminalActions, terminalView, useSessionShells } from "./store";
import s from "./Terminal.module.css";

const lastPart = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

export function TerminalTab({ session }: { session: SessionMeta }) {
  const { t } = useTranslation();
  const shells = useSessionShells(session.id);
  const screen = useRef<HTMLDivElement>(null);

  // The first shell of the session, once (the store claims it: a replayed effect opens no second one).
  useEffect(() => {
    void terminalActions.openFirst(session.id);
  }, [session.id]);

  // The open shell's screen in the tab, fitted as the panel resizes; out of it when the tab goes.
  const active = shells.active;
  useEffect(() => {
    const el = screen.current;
    const view = active ? terminalView(active) : null;
    if (!el || !view) return;
    // The theme may have changed while the screen was hidden.
    view.retheme();
    view.attach(el);
    view.focus();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => view.fit());
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      view.detach();
    };
  }, [active]);

  // macOS switches the theme: the screens take the new colors.
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!mq) return;
    const on = () => terminalActions.retheme();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  const error = shells.error;
  return (
    <div className={s.root} role="tabpanel">
      <div className={s.tabs} role="tablist" aria-label={t("terminal.shells")}>
        {shells.tabs.map((tab) => (
          <div key={tab.id} className={tab.id === active ? `${s.tab} ${s.tabActive}` : s.tab}>
            <button type="button" role="tab" aria-selected={tab.id === active} className={s.tabButton} onClick={() => terminalActions.select(session.id, tab.id)}>
              <Icon icon={SquareTerminal} size={13} className={s.tabIcon} />
              <span className={s.tabLabel}>
                {tab.shell} · {lastPart(tab.folder)}
              </span>
            </button>
            <button type="button" className={s.close} aria-label={t("terminal.close", { name: tab.shell })} onClick={() => terminalActions.close(tab.id)}>
              <Icon icon={X} size={12} />
            </button>
          </div>
        ))}
        <button type="button" className={s.add} aria-label={t("terminal.new")} title={t("terminal.new")} disabled={shells.opening} onClick={() => void terminalActions.open(session.id)}>
          <Icon icon={Plus} size={13} />
        </button>
      </div>
      <div className={s.screenWrap}>
        {active ? (
          // The shell owns its keys: ↵ and esc there never answer a permission card (xterm's input is an empty textarea).
          <div ref={screen} className={s.screen} data-testid="terminal-screen" data-own-keys="" />
        ) : (
          <div className={s.empty}>
            {error ? (
              <span className={s.error} role="alert">
                {t(`terminal.error.${error.code}`, { detail: error.detail ?? "" })}
              </span>
            ) : shells.opening ? (
              t("terminal.opening")
            ) : (
              t("terminal.none")
            )}
          </div>
        )}
      </div>
      {active && error && (
        <div className={s.errorLine} role="alert">
          {t(`terminal.error.${error.code}`, { detail: error.detail ?? "" })}
        </div>
      )}
      <div className={s.hint}>{t(session.worktree ? "terminal.hintWorktree" : "terminal.hintFolder")}</div>
    </div>
  );
}

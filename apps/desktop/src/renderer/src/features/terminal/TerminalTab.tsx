// The «Терминал» tab of the right panel (PANEL-094, DESIGN-SPEC 8.3, screens 23): the shell tabs (`zsh · s_7f3a`,
// «+» opens another; in the panel's header since POLISH-165, `TerminalTabStrip`), the open shell's screen, and the
// line at the bottom saying the agent does not see this shell. The first shell opens by itself the first time the tab
// shows for a session.
import { useEffect, useRef } from "react";
import { SquareTerminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "@code-gremlin/client";
import { Icon } from "@/ui";
import { HeaderTabStrip } from "@/features/right-panel/HeaderTabStrip";
import { lastPart } from "@/paths";
import { GitMissing } from "./GitMissing";
import { terminalActions, terminalView, useSessionShells } from "./store";
import s from "./Terminal.module.css";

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
      {shells.tabs.some((tab) => tab.id === active && tab.gitMissing) && <GitMissing />}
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

/**
 * The session's shells and «+» (POLISH-165): in the right panel's header, left of its icons, while «Терминал» is open,
 * as the browser's tabs (BRW-162). The tabs shrink to their least width, then the strip scrolls; the open one stays
 * in view.
 */
export function TerminalTabStrip({ session }: { session: SessionMeta }) {
  const { t } = useTranslation();
  const shells = useSessionShells(session.id);
  return (
    <HeaderTabStrip
      label={t("terminal.shells")}
      data={{ "data-terminal-strip": "" }}
      tabs={shells.tabs.map((tab) => {
        const label = `${tab.shell} · ${lastPart(tab.folder)}`;
        return { id: tab.id, label, icon: <Icon icon={SquareTerminal} size={13} />, title: label, closeLabel: t("terminal.close", { name: tab.shell }) };
      })}
      activeId={shells.active}
      onSelect={(id) => terminalActions.select(session.id, id)}
      onClose={(id) => terminalActions.close(id)}
      addLabel={t("terminal.new")}
      onAdd={() => void terminalActions.open(session.id)}
      addDisabled={shells.opening}
    />
  );
}

// «Демон устарел» / «Приложение устарело» (POLISH-065): the strip under the chat header when the daemon's
// protocol version differs from the app's. An older daemon (or one without a version) gets «Перезапустить»
// when this app started it, else a hint how to restart it; a newer daemon asks for a newer app. A match
// shows nothing. Presentational: the connected part is `ConnectedProtocolBanner` in connected.tsx.
import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ProtocolState } from "@code-gremlin/client";
import { Button, Icon } from "@/ui";
import s from "./DaemonBanner.module.css";

export interface ProtocolBannerProps {
  protocol: ProtocolState;
  /** «Перезапустить»: only for an older daemon this app started; absent, the hint says what to do. */
  onRestart?(): void;
  /** A restart is under way: the button waits. */
  busy?: boolean;
  /** Code of a failed restart, shown after the versions. */
  failure?: string | null;
  /**
   * Sessions running, queued, waiting for an answer or compacting: the restart stops them (they do not go on by
   * themselves, CHIP-024), so «Перезапустить» asks first.
   */
  activeSessions?: number;
}

export function ProtocolBanner({ protocol, onRestart, busy, failure, activeSessions = 0 }: ProtocolBannerProps) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  // Keyboard focus follows the buttons: into «Отмена» when the question opens, back to «Перезапустить»
  // after «Отмена» (`focusBack`), never on the first render.
  const focusBack = useRef(false);
  useEffect(() => {
    const target = confirming ? "cancel" : focusBack.current ? "restart" : null;
    focusBack.current = false;
    if (target) root.current?.querySelector<HTMLButtonElement>(`[data-focus="${target}"]`)?.focus();
  }, [confirming]);
  if (protocol.match === "match") return null;
  const daemonOld = protocol.match === "daemon_outdated";
  const versions =
    protocol.daemon === null ? t("protocol.versionsNone", { client: protocol.client }) : t("protocol.versions", { daemon: protocol.daemon, client: protocol.client });
  // The work stopped meanwhile: no need to ask any more.
  const asking = confirming && activeSessions > 0 && !!onRestart;
  const hint = asking
    ? t("protocol.confirm", { count: activeSessions })
    : daemonOld
      ? onRestart
        ? t("protocol.daemonHintOwned")
        : t("protocol.daemonHintAttached")
      : t("protocol.appHint");
  const restart = () => {
    setConfirming(false);
    onRestart?.();
  };
  return (
    <div ref={root} className={s.banner} data-stroke="" data-edge="bottom" data-protocol={protocol.match}>
      <span className={s.warnIcon}>
        <Icon icon={TriangleAlert} size={16} />
      </span>
      {/* A status, not an alert: the window works on, only some features are missing. */}
      <span className={s.title} role="status">
        {t(daemonOld ? "protocol.daemonOutdated" : "protocol.appOutdated")}
      </span>
      {/* The question replaces the hint: read out when it appears. The versions sit on a second line under it
          (POLISH-103), so they never squeeze the hint; the buttons stay on the right, centred on the strip. */}
      <span className={s.hint} id="protocol-hint" aria-live="polite">
        {hint}
        <span className={s.versions} data-protocol-versions="">
          {failure ? `${versions} · ${failure}` : versions}
        </span>
      </span>
      {daemonOld && onRestart && asking && (
        <>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            data-focus="cancel"
            aria-describedby="protocol-hint"
            onClick={() => {
              focusBack.current = true;
              setConfirming(false);
            }}
          >
            {t("protocol.cancel")}
          </Button>
          <Button variant="inverse" size="sm" disabled={busy} aria-describedby="protocol-hint" onClick={restart}>
            {t("protocol.restartAnyway")}
          </Button>
        </>
      )}
      {daemonOld && onRestart && !asking && (
        <Button variant="inverse" size="sm" disabled={busy} data-focus="restart" onClick={activeSessions > 0 ? () => setConfirming(true) : restart}>
          {t("protocol.restart")}
        </Button>
      )}
    </div>
  );
}

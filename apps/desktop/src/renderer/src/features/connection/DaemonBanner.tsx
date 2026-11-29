// «Нет связи с демоном» (DESIGN-SPEC 9.3, screen 16): the strip under the chat header with the
// address and the retry timer, «Перезапустить демон» and «Повторить»; and the footer row of the
// sidebar «демон не отвечает» (3.5). Presentational: the connected parts are in connected.tsx.
import { Unplug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Icon } from "@/ui";
import s from "./DaemonBanner.module.css";

export interface DaemonBannerProps {
  /** Mono note: the daemon address and «повтор через N с», or why the daemon did not start. */
  meta: string;
  onRetry?(): void;
  /** «Перезапустить демон»: only for the daemon this app started; absent, there is no button. */
  onRestart?(): void;
  /** A retry or restart is under way: the buttons wait. */
  busy?: boolean;
}

export function DaemonBanner({ meta, onRetry, onRestart, busy }: DaemonBannerProps) {
  const { t } = useTranslation();
  return (
    <div className={s.banner} data-stroke="" data-edge="bottom">
      <span className={s.icon}>
        <Icon icon={Unplug} size={16} />
      </span>
      {/* Only the title is announced: the timer changes every second. */}
      <span className={s.title} role="alert">
        {t("connection.title")}
      </span>
      <span className={s.meta}>{meta}</span>
      {onRestart && (
        <Button variant="secondary" size="sm" disabled={busy} onClick={onRestart}>
          {t("connection.restart")}
        </Button>
      )}
      <Button variant="inverse" size="sm" disabled={busy} onClick={onRetry}>
        {t("connection.retry")}
      </Button>
    </div>
  );
}

/** «● демон не отвечает» over the sidebar footer items (3.5), only while the link is down. */
export function DaemonDownRow() {
  const { t } = useTranslation();
  return (
    <div className={s.footerRow} role="status">
      <span className={s.dot} />
      <span className={s.footerText}>{t("connection.footer")}</span>
    </div>
  );
}

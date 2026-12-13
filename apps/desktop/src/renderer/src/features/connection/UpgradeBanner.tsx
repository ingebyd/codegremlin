// CLI-234: the strip under the chat header while main replaces a daemon of an older app version (one an older CLI
// started): a calm status, no buttons. «waiting»: the daemon is busy and is restarted once its work is done;
// «restarting»: the short break while the new daemon comes up. Presentational: `ConnectedUpgradeBanner` in connected.tsx.
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DaemonUpgradePhase } from "../../../../shared/api";
import { Icon } from "@/ui";
import s from "./DaemonBanner.module.css";

export function UpgradeBanner({ phase }: { phase: Exclude<DaemonUpgradePhase, null> }) {
  const { t } = useTranslation();
  return (
    <div className={s.banner} data-stroke="" data-edge="bottom" data-daemon-upgrade={phase}>
      <span className={s.infoIcon}>
        <Icon icon={RefreshCw} size={16} />
      </span>
      <span className={s.statusText} role="status">
        {t(phase === "waiting" ? "daemonUpgrade.waiting" : "daemonUpgrade.restarting")}
      </span>
    </div>
  );
}

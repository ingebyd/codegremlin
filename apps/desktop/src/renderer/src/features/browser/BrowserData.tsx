// «Очистить данные браузера» (BRW-154): a block of the «Web» settings. Clearing signs the user out of every site of
// the built-in browser, so it asks first; main clears the browser's own profile only (the app window keeps its own).
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog } from "@/ui";
import { SettingsBlock, SettingsRow } from "@/features/settings/SettingsRows";
import { browserAvailable } from "./store";
import s from "./Browser.module.css";

type Status = "idle" | "asking" | "clearing" | "done" | "failed";

export function BrowserDataBlock() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>("idle");
  if (!browserAvailable()) return null;
  const clear = async () => {
    setStatus("clearing");
    const ok = await window.agent!.browser.clearData().catch(() => false);
    setStatus(ok ? "done" : "failed");
  };
  return (
    <SettingsBlock title={t("browserData.title")}>
      <SettingsRow label={t("browserData.clear")} hint={t("browserData.clearHint")}>
        <Button size="sm" disabled={status === "clearing"} onClick={() => setStatus("asking")}>
          {t("browserData.clear")}
        </Button>
        {status === "done" && (
          <span className={s.dataNote} role="status">
            {t("browserData.done")}
          </span>
        )}
        {status === "failed" && (
          <span className={`${s.dataNote} ${s.error}`} role="alert">
            {t("browserData.failed")}
          </span>
        )}
      </SettingsRow>
      {status === "asking" && (
        <Dialog
          title={t("browserData.confirmTitle")}
          description={t("browserData.confirmText")}
          onClose={() => setStatus("idle")}
          actions={
            <>
              <Button onClick={() => setStatus("idle")}>{t("browserData.cancel")}</Button>
              <Button variant="danger" onClick={() => void clear()}>
                {t("browserData.confirm")}
              </Button>
            </>
          }
        />
      )}
    </SettingsBlock>
  );
}

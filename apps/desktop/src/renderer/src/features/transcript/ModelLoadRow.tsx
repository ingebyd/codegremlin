// The load of the session's model while a turn waits for its reply (CONN-140): «Загрузка модели… 12 с» with a
// spinner in place of the reply's caret, or the failure with its reason.
import { useTranslation } from "react-i18next";
import { useNow } from "@/features/chips/context";
import { reasonText } from "@/features/composer/ModelLoadLine";
import { useFormat } from "@/i18n/format";
import type { TranscriptItem } from "./model";
import { Spinner } from "./ToolCallRow";
import s from "./Transcript.module.css";

export function ModelLoadRow({ item }: { item: Extract<TranscriptItem, { kind: "modelLoad" }> }) {
  const { t } = useTranslation();
  const { number } = useFormat();
  const now = useNow(item.status === "loading");
  if (item.status === "failed") {
    return (
      <div className={[s.modelLoad, s.modelLoadFailed].join(" ")} role="alert" data-model-load="failed">
        {t("modelWake.failed", { model: item.modelId, reason: reasonText(t, item.error) })}
      </div>
    );
  }
  const seconds = Math.max(0, Math.floor((now - item.since) / 1000));
  return (
    <div className={s.modelLoad} data-model-load="loading">
      <Spinner />
      <span role="status">{t("modelWake.loading")}</span>
      <span className={s.modelLoadTime}>{t("modelWake.seconds", { seconds: number(seconds) })}</span>
    </div>
  );
}

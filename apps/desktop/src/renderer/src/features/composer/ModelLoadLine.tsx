// The load of the model a session (or the new session form) has picked (CONN-120): a line above the composer,
// «Загружается…» while the daemon loads it, the reason when the load failed. The choice of the model stays
// either way; a message sent meanwhile waits for the load in the daemon.
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { modelLoadKey, type SessionModelRef, type UserError } from "@code-gremlin/client";
import { useDaemonState } from "@code-gremlin/client/react";
import s from "./Composer.module.css";

const REASONS = ["model_load_failed", "model_not_found", "connection_auth_failed", "llm_unreachable"] as const;
type Reason = (typeof REASONS)[number];
const isReason = (code: string): code is Reason => (REASONS as readonly string[]).includes(code);

export function ModelLoadLine({ model }: { model: SessionModelRef | null | undefined }) {
  const { t } = useTranslation();
  const load = useDaemonState((st) => (model ? st.modelLoads[modelLoadKey(model.connectionId, model.modelId)] : undefined));
  if (!model || !load) return null;
  if (load.status === "loading") {
    return (
      <div className={s.loadLine} role="status">
        {t("modelLoad.line", { model: model.modelId })}
      </div>
    );
  }
  return (
    <div className={[s.loadLine, s.loadFailed].join(" ")} role="alert">
      {t("modelLoad.failed", { model: model.modelId, reason: reasonText(t, load.error) })}
    </div>
  );
}

/** The server's own words when it gave some, else a text by the code. */
export function reasonText(t: TFunction, error: UserError | undefined): string {
  if (error?.detail) return error.detail;
  const code = error?.code ?? "internal";
  if (isReason(code)) return t(`modelLoad.reasons.${code}`);
  return t("modelLoad.reasons.other", { code });
}

// The status dot of a model (CONN-141) next to it under the composer and in the new session form: green when the
// server has the model in memory (or does not say: Ollama, cloud), yellow when it answers but the model is not
// loaded, yellow pulsing while it loads (the server's own load, or one the daemon started: CONN-120, CONN-140),
// red when the server does not answer. The tooltip says which.
import { useTranslation } from "react-i18next";
import type { ModelCatalog, ModelRef } from "./catalog";
import s from "./ModelDot.module.css";

/** `online`: the server answers and does not say whether the model is loaded. */
export type ModelDotState = "loaded" | "notLoaded" | "loading" | "offline" | "online";

/** The dot of a model: from its connection (answers or not) and the model's flags (`loading`, `loaded`). */
export function modelDotState(online: boolean, model: { loaded?: boolean; loading?: boolean } | undefined): ModelDotState {
  if (!online) return "offline";
  if (model?.loading) return "loading";
  if (model?.loaded === true) return "loaded";
  if (model?.loaded === false) return "notLoaded";
  return "online";
}

/** The dot of a model reference in the catalog. */
export function catalogDotState(catalog: ModelCatalog, ref: ModelRef): ModelDotState {
  return modelDotState(catalog.connection(ref.connectionId).online, catalog.status(ref));
}

const TIPS = { loaded: "modelDot.loaded", notLoaded: "modelDot.notLoaded", loading: "modelDot.loading", offline: "modelDot.offline" } as const;

export function ModelDot({ state, className }: { state: ModelDotState; className?: string }) {
  const { t } = useTranslation();
  const tip = state === "online" ? undefined : t(TIPS[state]);
  return <span className={[s.dot, state !== "online" && state !== "loaded" && s[state], className].filter(Boolean).join(" ")} data-model-dot={state} title={tip} />;
}

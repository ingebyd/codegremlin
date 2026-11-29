// A change of the session's model in the transcript (POLISH-085, no design): the compaction strip's divider
// (a line, mono text, a line) with «Модель: A → B», without a chevron (nothing to expand). A model of another
// connection than the one it replaces goes with its connection's name.
import { useTranslation } from "react-i18next";
import type { SessionModelRef } from "@code-gremlin/client";
import { useModelCatalog } from "@/features/composer/catalog";
import cs from "@/features/compaction/Compaction.module.css";

export function ModelChangeStrip({ from, to }: { from: SessionModelRef; to: SessionModelRef }) {
  const { t } = useTranslation();
  const catalog = useModelCatalog();
  const both = from.connectionId !== to.connectionId;
  const label = (ref: SessionModelRef) =>
    both ? t("modelChange.withConnection", { model: ref.modelId, connection: catalog.connection(ref.connectionId).name }) : ref.modelId;
  const text = t("modelChange.strip", { from: label(from), to: label(to) });
  return (
    <div className={cs.strip}>
      <div className={cs.divider} role="separator" aria-label={text}>
        <span className={cs.label} title={text}>
          {text}
        </span>
      </div>
    </div>
  );
}

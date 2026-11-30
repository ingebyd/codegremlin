// Web data in the session's context (WEB-137): a quiet line above the composer, «Веб-данные в контексте: опасные
// действия спрашивают · bun.sh, поиск «bun»», while `SessionMeta.webTaint` is set (protocol 31). The tooltip says why
// and when the mark goes. Nothing for a clean session or a daemon before protocol 31.
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { WebTaintSource } from "@code-gremlin/client";
import { useSession } from "@code-gremlin/client/react";
import s from "@/features/composer/Composer.module.css";

/** Names shown on the line before «ещё N». */
const SHOWN = 3;

/** What was read, newest first, each once: domains of pages, «поиск «…»» of searches. */
export function taintNames(t: TFunction, list: readonly WebTaintSource[]): string[] {
  const names: string[] = [];
  for (const x of [...list].reverse()) {
    const name = x.kind === "fetch" ? x.domain : t("webTaint.search", { query: x.query });
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

export function WebTaintLine({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const session = useSession(sessionId);
  const taint = session?.webTaint;
  // Bypass asks nothing (codex round 1): the line says so instead of promising cards.
  const bypass = session?.permissionMode === "bypass";
  if (!taint || taint.length === 0) return null;
  const names = taintNames(t, taint);
  const shown = names.slice(0, SHOWN).join(", ");
  const rest = names.length - SHOWN;
  const list = rest > 0 ? `${shown}, ${t("webTaint.more", { count: rest })}` : shown;
  return (
    <div className={s.loadLine} role="status" data-web-taint title={t(bypass ? "webTaint.hintBypass" : "webTaint.hint", { list: names.join(", ") })}>
      {t(bypass ? "webTaint.lineBypass" : "webTaint.line")}
      {list ? ` · ${list}` : ""}
    </div>
  );
}

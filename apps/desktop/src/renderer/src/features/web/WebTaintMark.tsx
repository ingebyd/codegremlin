// Web data in the session's context (WEB-137, POLISH-184): a small shield in the row under the composer, next to the
// permission mode, while `SessionMeta.webTaint` is set (protocol 31). Hovering or focusing it shows what the model
// read, that risky actions ask because of it (in Bypass: that nothing asks), and when the mark goes. Nothing for a
// clean session or a daemon before protocol 31.
import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { WebTaintSource } from "@code-gremlin/client";
import { useSession } from "@code-gremlin/client/react";
import { Icon, Tooltip } from "@/ui";
import s from "@/features/composer/Composer.module.css";

/** Names shown before «ещё N». */
const SHOWN = 3;
/** A search query longer than this is cut with «…» (codex round 2: three 400-character queries do not fit above the shield). */
const QUERY_MAX = 60;

const cut = (q: string) => (q.length > QUERY_MAX ? `${q.slice(0, QUERY_MAX - 1)}…` : q);

/** What was read, newest first, each once: domains of pages, «поиск «…»» of searches. */
export function taintNames(t: TFunction, list: readonly WebTaintSource[]): string[] {
  const names: string[] = [];
  for (const x of [...list].reverse()) {
    const name = x.kind === "fetch" ? x.domain : t("webTaint.search", { query: cut(x.query) });
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The tooltip's lines: what was read, what it means in this mode, when the mark goes. */
export function taintLines(t: TFunction, list: readonly WebTaintSource[], bypass: boolean): string[] {
  const names = taintNames(t, list);
  const shown = names.slice(0, SHOWN).join(", ");
  const rest = names.length - SHOWN;
  const read = rest > 0 ? `${shown}, ${t("webTaint.more", { count: rest })}` : shown;
  return [t("webTaint.read", { list: read }), t(bypass ? "webTaint.whyBypass" : "webTaint.why"), t("webTaint.until")];
}

/** `bypass`: the session's effective mode is Bypass (nothing asks). `open`: the tooltip shown from the start (the stand). */
export function WebTaintMark({ sessionId, bypass, open }: { sessionId: string; bypass: boolean; open?: boolean }) {
  const taint = useSession(sessionId)?.webTaint;
  // The shield's hover and focus go with it (codex round 2): a later mark starts closed.
  if (!taint || taint.length === 0) return null;
  return <Shield taint={taint} bypass={bypass} initiallyOpen={open ?? false} />;
}

function Shield({ taint, bypass, initiallyOpen }: { taint: readonly WebTaintSource[]; bypass: boolean; initiallyOpen: boolean }) {
  const { t } = useTranslation();
  // Hover and focus each keep the tooltip up (codex round 1): leaving one does not hide it while the other holds.
  // Escape hides it wherever the focus is, until the pointer or the focus comes to the shield again.
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = (initiallyOpen || hover || focus) && !dismissed;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDismissed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  const lines = taintLines(t, taint, bypass);
  return (
    <span
      className={[s.webTaint, bypass && s.webTaintBypass].filter(Boolean).join(" ")}
      role="img"
      tabIndex={0}
      // Enter and Escape on the shield are not a pending permission card's (codex round 1).
      data-own-keys=""
      data-web-taint={bypass ? "bypass" : "ask"}
      // While the tooltip is up its Escape comes first: a pending card's Esc does not deny (codex round 2).
      data-escape-first={open ? "" : undefined}
      aria-label={[t("webTaint.label"), ...lines].join(". ")}
      onMouseEnter={() => {
        setHover(true);
        setDismissed(false);
      }}
      onMouseLeave={() => setHover(false)}
      onFocus={() => {
        setFocus(true);
        setDismissed(false);
      }}
      onBlur={() => setFocus(false)}
    >
      <Icon icon={ShieldAlert} size={14} />
      {open && (
        <Tooltip className={s.webTaintTip}>
          <span className={s.webTaintLines}>
            {lines.map((l) => (
              <span key={l}>{l}</span>
            ))}
          </span>
        </Tooltip>
      )}
    </span>
  );
}

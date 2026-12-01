// A browser call of the agent in the transcript (BRW-157, no design; a quiet line like the web tools', WEB-136): what it
// did, what it named (a ref, the keys, the query), the page's host and title. A click opens the «Браузер» tab, where
// the page is. Host and title come from the page: shown as text only.
import { Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { BrowserCallInfo } from "@code-gremlin/client";
import { Icon } from "@/ui";
import { panelActions } from "@/features/right-panel/panelStore";
import { browserAvailable } from "./store";
import s from "../web/WebParts.module.css";

const ACTIONS = ["navigate", "read_page", "get_text", "find", "click", "type", "key", "scroll", "screenshot", "console", "network", "tabs"] as const;
type Action = (typeof ACTIONS)[number] | "other";
const actionOf = (a: string): Action => ((ACTIONS as readonly string[]).includes(a) ? (a as Action) : "other");

export function BrowserCallNote({ browser, target }: { browser: BrowserCallInfo; target?: string }) {
  const { t } = useTranslation();
  const verb: string = t(`browserCall.action.${actionOf(browser.action)}`);
  const tip = [browser.url, browser.title].filter(Boolean).join("\n");
  const body = (
    <>
      <span className={s.chevronSpace} />
      <Icon icon={Globe} size={14} />
      <span className={s.verb}>{verb}</span>
      {target && <span className={s.domain}>{target}</span>}
      {browser.domain && <span className={s.domain}>{browser.domain}</span>}
      {browser.title && <span className={s.title}>{browser.title}</span>}
    </>
  );
  return (
    <div className={s.web} data-browser-call={browser.action}>
      {browserAvailable() ? (
        <button type="button" className={`${s.link} ${s.head}`} title={tip || undefined} aria-label={t("browserCall.open")} onClick={() => panelActions.showBrowser()}>
          {body}
        </button>
      ) : (
        <span className={`${s.link} ${s.head}`} title={tip || undefined}>
          {body}
        </span>
      )}
    </div>
  );
}

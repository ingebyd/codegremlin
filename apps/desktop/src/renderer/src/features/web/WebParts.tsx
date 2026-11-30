// The web tools in the transcript (WEB-136, no design; quiet lines like the memory's, MEM-130): a `web_search` is
// the line «Искал «…»: N результатов» that opens the list of results with their domains, a `web_fetch` is the page
// it read (domain, title, size, «обрезано»). A click on a result or on the page opens its URL in the system's
// browser (main checks it is http(s)). Titles come from the web: shown as text only, never as markup.
import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, FileText, Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { WebFetchResult, WebSearchHit, WebSearchResult } from "@code-gremlin/client";
import { webUrl } from "../../../../shared/webUrl";
import { Icon } from "@/ui";
import { useBytes } from "@/features/transcript/ToolCallRow";
import s from "./WebParts.module.css";

/** Opens an http(s) URL in the browser; anything else does nothing. */
export function openWebUrl(url: string): void {
  const href = webUrl(url);
  if (href) window.agent?.openUrl?.(href);
}

/** «Искал «…»: N результатов», a click opens the results. */
export function WebSearchFinds({ search }: { search: WebSearchResult }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const count = search.results.length;
  const text = count > 0 ? t("webSearch.found", { query: search.query, count }) : t("webSearch.nothing", { query: search.query });
  return (
    <div className={s.web} data-web-search="">
      {count > 0 ? (
        <button type="button" className={s.head} aria-expanded={open} onClick={() => setOpen((x) => !x)}>
          <Icon icon={open ? ChevronDown : ChevronRight} size={14} />
          <Icon icon={Globe} size={14} />
          <span className={s.headText}>{text}</span>
        </button>
      ) : (
        <div className={s.head}>
          <span className={s.chevronSpace} />
          <Icon icon={Globe} size={14} />
          <span className={s.headText}>{text}</span>
        </div>
      )}
      {open && count > 0 && (
        <ul className={s.hits}>
          {search.results.map((h, i) => (
            <Hit key={`${i}-${h.url}`} hit={h} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Hit({ hit }: { hit: WebSearchHit }) {
  const { t } = useTranslation();
  // The daemon puts the host in place of a missing title (packages/daemon/src/web/search.ts): the URL tells such
  // results apart.
  const title = hit.title && hit.title !== hit.domain ? hit.title : hit.url;
  const tip = [hit.url, hit.snippet].filter(Boolean).join("\n");
  return (
    <li className={s.hit} data-web-hit={hit.url}>
      <WebLink url={hit.url} label={t("webSearch.open", { url: hit.url })} tip={tip}>
        <span className={s.domain}>{hit.domain}</span>
        <span className={s.title}>{title}</span>
      </WebLink>
    </li>
  );
}

/** The page a `web_fetch` read: domain, title, size and «обрезано». */
export function WebFetchNote({ fetch }: { fetch: WebFetchResult }) {
  const { t } = useTranslation();
  const bytes = useBytes();
  const url = fetch.finalUrl || fetch.url;
  const redirected = fetch.finalUrl && fetch.finalUrl !== fetch.url;
  const tip = redirected ? t("webFetch.redirected", { from: fetch.url, to: fetch.finalUrl }) : url;
  return (
    <div className={s.web} data-web-fetch="">
      <WebLink url={url} label={t("webFetch.open", { url })} tip={tip} head>
        <span className={s.chevronSpace} />
        <Icon icon={FileText} size={14} />
        <span className={s.verb}>{t("webFetch.read")}</span>
        <span className={s.domain}>{fetch.domain}</span>
        {fetch.title && <span className={s.title}>{fetch.title}</span>}
        <span className={s.size}>{bytes(fetch.bytes)}</span>
        {fetch.truncated && (
          <span className={s.cut} title={t("webFetch.truncatedHint", { chars: fetch.chars })}>
            {t("webFetch.truncated")}
          </span>
        )}
      </WebLink>
    </div>
  );
}

/** A link that opens `url` in the browser; a URL that is not http(s) is plain text. */
function WebLink({ url, label, tip, head, children }: { url: string; label: string; tip: string; head?: boolean; children: ReactNode }) {
  const cls = [s.link, head && s.head].filter(Boolean).join(" ");
  if (!webUrl(url)) {
    return (
      <span className={cls} title={tip}>
        {children}
      </span>
    );
  }
  return (
    <button type="button" className={cls} title={tip} aria-label={label} onClick={() => openWebUrl(url)}>
      {children}
    </button>
  );
}

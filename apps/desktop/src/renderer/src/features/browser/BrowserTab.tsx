// The «Браузер» tab of the right panel (BRW-154, docs/prd/browser.md): the browser's tabs («+», «×»; in the panel's
// header since BRW-162, `BrowserTabStrip`), the toolbar
// (back, forward, reload or stop, the address bar, «Открыть в системном браузере»), a loading line, and the page's
// area. The page itself is a native `WebContentsView` main lays over that area (`src/main/browser.ts`): this component
// only reports where the area is, every frame it moves or resizes (the panel's edge, the window, fullscreen), and
// hides it when the tab goes away or a dialog opens over the window. Under the page, the area shows what to do when
// there is nothing to show (an empty tab, a failed load).
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject, type WheelEvent } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Plus, RotateCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { BrowserBounds, BrowserTabState } from "../../../../shared/api";
import { Icon, IconButton } from "@/ui";
import { useOverlayOpen } from "@/ui/overlays";
import { webUrl } from "../../../../shared/webUrl";
import { displayAddress, resolveAddress, tabName } from "./address";
import { startBrowser, useBrowserStore } from "./store";
import s from "./Browser.module.css";

export interface BrowserTabProps {
  /** The user's SearXNG (settings, «Web»): the address bar searches there; without one it takes addresses only. */
  searxngUrl?: string | null;
}

export function BrowserTab({ searxngUrl }: BrowserTabProps) {
  const { t } = useTranslation();
  const api = window.agent?.browser;
  useEffect(() => startBrowser(), []);
  const { tabs, activeId } = useBrowserStore((x) => x.state);
  const loaded = useBrowserStore((x) => x.loaded);
  const active = tabs.find((x) => x.id === activeId) ?? null;
  const area = useRef<HTMLDivElement>(null);
  const overlay = useOverlayOpen();
  usePageArea(area, !overlay);

  return (
    <div className={s.root} role="tabpanel">
      <Toolbar key={active?.id ?? "none"} tab={active} searxngUrl={searxngUrl ?? null} />
      {/* Always 2 tall, so the page does not jump when a load starts. */}
      <div className={s.progress}>{active?.loading && <span className={s.progressBar} role="progressbar" aria-label={t("browser.loading")} />}</div>
      <div ref={area} className={s.page} data-testid="browser-page">
        {!loaded ? null : !active ? (
          <span className={s.note}>{t("browser.none")}</span>
        ) : active.error ? (
          <div className={s.failed}>
            <span className={s.error} role="alert">
              {t("browser.failed", { error: active.error })}
            </span>
            <button type="button" className={s.retry} onClick={() => api?.reload(active.id)}>
              {t("browser.retry")}
            </button>
          </div>
        ) : !active.url ? (
          <span className={s.note}>{t(searxngUrl ? "browser.emptySearch" : "browser.empty")}</span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The browser's tabs and «+» (BRW-162): in the right panel's header, left of its icons, while «Браузер» is open. The
 * tabs shrink to their least width, then the strip scrolls sideways (the wheel too); the open tab is kept in view.
 */
export function BrowserTabStrip() {
  const { t } = useTranslation();
  const api = window.agent?.browser;
  useEffect(() => startBrowser(), []);
  const { tabs, activeId } = useBrowserStore((x) => x.state);
  const strip = useRef<HTMLDivElement>(null);
  // The open tab in view: when it changes, a tab comes or goes, or the strip narrows (the panel's edge). Only the
  // strip scrolls (scrollIntoView would move the card's clipped ancestors too).
  useEffect(() => {
    const box = strip.current;
    if (!box) return;
    const reveal = () => {
      const tab = box.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.parentElement;
      if (!tab) return;
      const left = tab.offsetLeft - box.offsetLeft;
      if (left < box.scrollLeft) box.scrollLeft = left;
      else if (left + tab.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = left + tab.offsetWidth - box.clientWidth;
    };
    reveal();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [activeId, tabs.length]);
  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
    el.scrollLeft += e.deltaY;
  };
  const name = (tab: BrowserTabState) => tab.title || (tab.url ? tabName(tab.url) : t("browser.untitled"));
  return (
    <div ref={strip} className={s.tabs} role="tablist" aria-label={t("browser.tabs")} data-browser-strip="" onWheel={onWheel}>
      {tabs.map((tab) => (
        <div key={tab.id} className={tab.id === activeId ? `${s.tab} ${s.tabActive}` : s.tab} title={tab.url || undefined}>
          <button type="button" role="tab" aria-selected={tab.id === activeId} className={s.tabButton} onClick={() => api?.selectTab(tab.id)}>
            {tab.favicon ? <img className={s.favicon} src={tab.favicon} alt="" width={13} height={13} /> : <Icon icon={Globe} size={13} className={s.tabIcon} />}
            <span className={s.tabLabel}>{name(tab)}</span>
          </button>
          <button type="button" className={s.close} aria-label={t("browser.close", { name: name(tab) })} onClick={() => api?.closeTab(tab.id)}>
            <Icon icon={X} size={12} />
          </button>
        </div>
      ))}
      <button type="button" className={s.add} aria-label={t("browser.newTab")} title={t("browser.newTab")} onClick={() => api?.newTab()}>
        <Icon icon={Plus} size={13} />
      </button>
    </div>
  );
}

/** The toolbar of the open tab, keyed by it: a half-typed address never moves to another tab. */
function Toolbar({ tab, searxngUrl }: { tab: BrowserTabState | null; searxngUrl: string | null }) {
  const { t } = useTranslation();
  const api = window.agent?.browser;
  const [draft, setDraft] = useState<string | null>(null);
  /** Why the bar's text was not loaded: an address of another scheme, or words without a search set up. */
  const [note, setNote] = useState<"unsupported" | "noSearch" | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const url = tab?.url ?? "";
  // The page went elsewhere (a link, back): the bar shows where, unless the user is typing.
  useEffect(() => {
    if (document.activeElement !== input.current) setDraft(null);
  }, [url]);
  // An empty tab: the bar is where the user starts.
  useEffect(() => {
    if (tab && !tab.url) input.current?.focus();
  }, [tab?.id]);
  const text = draft ?? (url ? displayAddress(url) : "");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const target = resolveAddress(text, searxngUrl);
    if (!target) {
      const typed = text.trim();
      setNote(!typed ? null : /^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^https?:/i.test(typed) ? "unsupported" : "noSearch");
      return;
    }
    setNote(null);
    setDraft(null);
    input.current?.blur();
    if (tab) api?.navigate(tab.id, target);
    else api?.newTab(target);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    setDraft(null);
    setNote(null);
    input.current?.blur();
  };
  const loading = !!tab?.loading;
  return (
    <>
      <div className={s.toolbar}>
        <IconButton icon={ArrowLeft} size={22} label={t("browser.back")} title={t("browser.back")} disabled={!tab?.canGoBack} onClick={() => tab && api?.back(tab.id)} />
        <IconButton icon={ArrowRight} size={22} label={t("browser.forward")} title={t("browser.forward")} disabled={!tab?.canGoForward} onClick={() => tab && api?.forward(tab.id)} />
        <IconButton
          icon={loading ? X : RotateCw}
          size={22}
          label={t(loading ? "browser.stop" : "browser.reload")}
          title={t(loading ? "browser.stop" : "browser.reload")}
          disabled={!tab?.url}
          onClick={() => tab && (loading ? api?.stop(tab.id) : api?.reload(tab.id))}
        />
        <form className={s.addressForm} onSubmit={submit}>
          <input
            ref={input}
            className={s.address}
            data-own-keys=""
            aria-label={t("browser.address")}
            placeholder={t(searxngUrl ? "browser.placeholderSearch" : "browser.placeholder")}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            inputMode="url"
            value={text}
            aria-invalid={note !== null || undefined}
            onChange={(e) => {
              setDraft(e.target.value);
              setNote(null);
            }}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={onKeyDown}
          />
        </form>
        <IconButton icon={ExternalLink} size={22} label={t("browser.external")} title={t("browser.external")} disabled={!webUrl(tab?.url)} onClick={() => tab && api?.openExternal(tab.id)} />
      </div>
      {note && (
        <div className={s.noteLine} role="status">
          {t(note === "unsupported" ? "browser.unsupported" : "browser.noSearch")}
        </div>
      )}
    </>
  );
}

/**
 * Tells main where the page's area is (CSS px of the window), each frame it changes, and null when it goes away or
 * `shown` is false: the native page follows the panel's edge, the window and its fullscreen.
 */
function usePageArea(ref: RefObject<HTMLDivElement | null>, shown: boolean): void {
  useLayoutEffect(() => {
    const api = window.agent?.browser;
    const el = ref.current;
    if (!api) return;
    if (!el || !shown) {
      api.setBounds(null);
      return;
    }
    let last = "";
    const measure = () => {
      const r = el.getBoundingClientRect();
      const b: BrowserBounds = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
      const visible = b.width > 0 && b.height > 0;
      const key = visible ? `${b.x},${b.y},${b.width},${b.height}` : "none";
      if (key === last) return;
      last = key;
      api.setBounds(visible ? b : null);
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener("resize", measure);
    // The panel moves without resizing too (the sidebar, an animation): checked every frame, sent only on a change.
    let frame = 0;
    const tick = () => {
      measure();
      frame = requestAnimationFrame(tick);
    };
    if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      api.setBounds(null);
    };
  }, [ref, shown]);
}

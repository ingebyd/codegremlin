// Selection menu (DESIGN-SPEC 5.8, screens 8 and 9, POLISH-079). Text selected in the transcript gets a
// bar 8 above it: «Запустить чип с контекстом» and «Ответить» (no microphone until there is voice input).
// «Ответить» opens a field 8 under the selection: the quote with a rule on the left, the field, send,
// the hints. ↵ sends one message to this session (the quote as markdown `>`, then the text), esc closes.
//
// The chip parts (the bar's chip button, the field's chip icon, ⌘↵ and its hint) show only when the
// owner passes `onStartChip`; POLISH-080 passes it where the daemon can start a chip by hand. A chip
// starts in the field: the bar's button opens it with the quote alone. While the daemon makes the chip
// (its title comes from the model, seconds) the field says so; on success it closes, on a failure it
// stays open with the error.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Reply, Split } from "lucide-react";
import { Icon } from "@/ui/Icon";
import { enterAction } from "@/features/composer/keys";
import { cleanQuote } from "./quote";
import s from "./SelectionMenu.module.css";

/** How a chip start ended: true started, false not (the field stays open), a text: not, and why (shown in the field). */
export type ChipStartResult = boolean | string;

export interface SelectionActions {
  /**
   * Sends the reply to this session; false keeps the field open (not sent, e.g. no connection). The daemon
   * may refuse it after the field closed: `onRejected` gets why, and the field opens again with the text
   * (POLISH-084).
   */
  onReply(quote: string, text: string, onRejected?: (error: string) => void): boolean;
  /**
   * Starts a chip with this context (POLISH-080). Absent: no chip button, no chip icon, no ⌘↵. From the
   * bar `text` is empty; from the field it is what the user typed. Anything but true keeps the field open;
   * a promise keeps it waiting until it settles.
   */
  onStartChip?(quote: string, text: string): ChipStartResult | Promise<ChipStartResult>;
}

/** Space between the selection and the bar or the field (screens 8 and 9). */
const GAP = 8;
/** Name of the CSS highlight that keeps the quoted text marked while the focus is in the field. */
const HIGHLIGHT = "gremlin-quote";

// ----- presentational parts (also drawn by the stand) -----

export function SelectionToolbar({ onReply, onStartChip }: { onReply(): void; onStartChip?: () => void }) {
  const { t } = useTranslation();
  // The selection stays: a press on the bar does not take the focus or collapse it.
  return (
    <div role="toolbar" aria-label={t("selectionMenu.label")} className={s.toolbar} data-stroke="line-strong" data-selection-menu onMouseDown={(e) => e.preventDefault()}>
      {onStartChip && (
        <>
          <button type="button" className={s.button} onClick={onStartChip}>
            <Icon icon={Split} size={13} />
            {t("selectionMenu.startChip")}
          </button>
          <span className={s.sep} aria-hidden />
        </>
      )}
      <button type="button" className={s.button} onClick={onReply}>
        <Icon icon={Reply} size={13} />
        {t("selectionMenu.reply")}
      </button>
    </div>
  );
}

export interface QuoteReplyProps {
  quote: string;
  onSend(text: string): void;
  onClose(): void;
  onStartChip?: (text: string) => void;
  /** Starting text (the stand draws the design's typed text). */
  initialText?: string;
  /** Takes the focus when it opens (the stand turns it off: no caret in the capture). */
  autoFocus?: boolean;
  /** A chip is being started from this field: the chip actions wait. */
  chipPending?: boolean;
  /** Why the last chip start failed. */
  chipError?: string;
  /** Why the daemon refused the reply sent from this field (it opened again with the text, POLISH-084). */
  sendError?: string;
}

export function QuoteReply({ quote, onSend, onClose, onStartChip, initialText = "", autoFocus = true, chipPending = false, chipError, sendError }: QuoteReplyProps) {
  const { t } = useTranslation();
  const [text, setText] = useState(initialText);
  const field = useRef<HTMLTextAreaElement>(null);
  const hasText = text.trim() !== "";

  // The field grows with the text up to its max height.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  useEffect(() => {
    if (autoFocus) field.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  // esc anywhere in the field (the text, its buttons) closes it.
  const onDialogKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onClose();
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = enterAction(e);
    if (!action) return;
    e.preventDefault();
    // While a chip starts, the field waits: its text went with the chip.
    if (chipPending) return;
    // A chip may go with the quote alone (as from the bar); a reply needs text.
    if (action === "queue") {
      if (onStartChip) onStartChip(text);
    } else if (hasText) onSend(text);
  };

  return (
    // Own keys: ↵ and esc here never reach the permission card (CONN-038).
    <div role="dialog" aria-label={t("selectionMenu.field")} className={s.reply} data-stroke="line-strong" data-selection-menu data-own-keys onKeyDown={onDialogKeyDown}>
      <div className={s.quote}>
        <div className={s.quoteText}>{quote}</div>
      </div>
      <div className={s.row}>
        <textarea
          ref={field}
          className={s.field}
          rows={1}
          value={text}
          readOnly={chipPending}
          placeholder={t("selectionMenu.placeholder")}
          aria-label={t("selectionMenu.field")}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {onStartChip && (
          <button type="button" className={s.side} aria-label={t("selectionMenu.chip")} title={t("selectionMenu.chip")} disabled={chipPending} onClick={() => onStartChip(text)}>
            <Icon icon={Split} size={15} />
          </button>
        )}
        <button type="button" className={s.send} aria-label={t("selectionMenu.send")} disabled={!hasText || chipPending} onClick={() => onSend(text)}>
          <Icon icon={ArrowUp} size={14} />
        </button>
      </div>
      {(chipPending || chipError || sendError) && (
        <div className={!chipPending ? s.chipError : s.chipStatus} role={!chipPending ? "alert" : "status"}>
          {chipPending ? t("chipStart.pending") : (chipError ?? sendError)}
        </div>
      )}
      <div className={s.hints}>
        <span>{t("selectionMenu.hintReply")}</span>
        {onStartChip && <span>{t("selectionMenu.hintChip")}</span>}
        <span>{t("selectionMenu.hintClose")}</span>
      </div>
    </div>
  );
}

// ----- the layer in the transcript -----

/** A chip start from the field: under way, or failed with this text. */
type ChipState = { pending: true } | { pending: false; error?: string };

/** A reply the daemon refused: its text and why (the field opens again with them, POLISH-084). */
type Refused = { text: string; error: string; seq: number };

type Mode = { kind: "none" } | { kind: "menu" | "reply"; range: Range; quote: string; chip?: ChipState; refused?: Refused };

const NONE: Mode = { kind: "none" };

/** A place that types text: a selection there is the field's own (the composer, the reply field). */
function editable(node: Node | null): boolean {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  return !!el?.closest("input, textarea, [contenteditable=''], [contenteditable='true'], [data-selection-menu]");
}

/** The selection, when it lies in the column and outside any field: its range and cleaned text. */
function columnSelection(column: HTMLElement): { range: Range; quote: string } | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const active = document.activeElement;
  if (active && active !== document.body && editable(active)) return null;
  const range = sel.getRangeAt(0);
  if (!column.contains(range.commonAncestorContainer) || editable(range.commonAncestorContainer)) return null;
  const quote = cleanQuote(sel.toString());
  return quote ? { range: range.cloneRange(), quote } : null;
}

/** The range's box in the coordinates of `box` (null where layout gives none, as in jsdom). */
function rangeBox(range: Range, box: HTMLElement): { top: number; bottom: number; left: number; right: number } | null {
  if (typeof range.getBoundingClientRect !== "function") return null;
  const r = range.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  return { top: r.top - b.top, bottom: r.bottom - b.top, left: r.left - b.left, right: r.right - b.left };
}

function setHighlight(range: Range | null) {
  const registry = typeof CSS !== "undefined" ? (CSS as unknown as { highlights?: Map<string, unknown> }).highlights : undefined;
  const Ctor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry) return;
  if (range && Ctor) registry.set(HIGHLIGHT, new Ctor(range));
  else registry.delete(HIGHLIGHT);
}

export interface SelectionLayerProps {
  actions: SelectionActions;
  /** The transcript column: selections inside it get the menu. */
  column: RefObject<HTMLElement | null>;
  /** The positioned box the layer draws in (it scrolls with the transcript; its parent is the scroll area). */
  content: RefObject<HTMLElement | null>;
  /** Closes the menu when it changes (another session opened). */
  resetKey?: string;
}

export function SelectionLayer({ actions, column, content, resetKey }: SelectionLayerProps) {
  const [mode, setMode] = useState<Mode>(NONE);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const popup = useRef<HTMLDivElement>(null);
  /** Where the field was last placed: a field opened again over text that was re-rendered keeps that place. */
  const lastPlace = useRef<{ left: string; top: string } | null>(null);
  const refusedSeq = useRef(0);
  /** Refused replies that came while another field was open: each opens when the field before it closes. */
  const refusedLater = useRef<Mode[]>([]);

  const close = useCallback(() => setMode(NONE), []);
  useEffect(close, [resetKey, close]);

  // The bar comes when a selection is made (mouse up, a key up) and goes when it collapses or leaves the column.
  useEffect(() => {
    const check = () => {
      if (modeRef.current.kind === "reply") return;
      // The focus came to the bar's own button (Tab): the selection it was made for stays.
      if (modeRef.current.kind === "menu" && popup.current?.contains(document.activeElement)) return;
      const col = column.current;
      const found = col ? columnSelection(col) : null;
      setMode(found ? { kind: "menu", ...found } : NONE);
    };
    const later = () => setTimeout(check, 0);
    const onSelectionChange = () => {
      if (modeRef.current.kind !== "menu") return;
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed) setMode(NONE);
    };
    // A press outside the field closes it (the text typed there goes too).
    const onMouseDown = (e: MouseEvent) => {
      if (modeRef.current.kind !== "reply") return;
      if (e.target instanceof Node && popup.current?.contains(e.target)) return;
      setMode(NONE);
    };
    document.addEventListener("mouseup", later);
    document.addEventListener("keyup", later);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onMouseDown, true);
    return () => {
      document.removeEventListener("mouseup", later);
      document.removeEventListener("keyup", later);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [column]);

  // A refused reply kept while another field was open: offered again once no field is open.
  useEffect(() => {
    if (mode.kind === "none" && refusedLater.current.length > 0) setMode(refusedLater.current.shift()!);
  }, [mode]);
  useEffect(() => {
    refusedLater.current = [];
  }, [resetKey]);

  // The quoted text stays marked while the field is open.
  useEffect(() => {
    setHighlight(mode.kind === "reply" ? mode.range : null);
    return () => setHighlight(null);
  }, [mode]);

  // Place the bar over the selection (under it when there is no room above) and the field under it,
  // centered on it and kept inside the column. Again when the content moves (text streams in, resize).
  useLayoutEffect(() => {
    if (mode.kind === "none") return;
    const place = () => {
      const el = popup.current;
      const box = content.current;
      const col = column.current;
      if (!el || !box || !col) return;
      // The selected text was replaced (a reply re-rendered): the bar goes; the field keeps its place and its quote.
      if (mode.range.collapsed) {
        if (mode.kind === "menu") setMode(NONE);
        else if (!el.style.top && lastPlace.current) {
          el.style.left = lastPlace.current.left;
          el.style.top = lastPlace.current.top;
        }
        return;
      }
      const at = rangeBox(mode.range, box);
      if (!at) return;
      const c = col.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      const colLeft = c.left - b.left;
      const colRight = c.right - b.left;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const left = Math.max(colLeft, Math.min((at.left + at.right) / 2 - w / 2, colRight - w));
      // Above only where it is in view: the scroll area's visible part, in the content box's coordinates.
      const scroller = box.parentElement?.getBoundingClientRect();
      const visibleTop = Math.max(0, scroller ? scroller.top - b.top : 0);
      const visibleBottom = scroller ? scroller.bottom - b.top : Infinity;
      const above = at.top - GAP - h;
      let top = mode.kind === "menu" && above >= visibleTop ? above : at.bottom + GAP;
      // A selection taller than the view (dragged over several screens): the bar stays in view at its edge.
      if (mode.kind === "menu" && top + h > visibleBottom && visibleBottom - h >= visibleTop) top = Math.max(visibleTop, visibleBottom - GAP - h);
      el.style.left = `${Math.round(left)}px`;
      el.style.top = `${Math.round(top)}px`;
      if (mode.kind === "reply") lastPlace.current = { left: el.style.left, top: el.style.top };
    };
    place();
    // The field under a selection near the bottom would open below the visible part: bring it in.
    if (mode.kind === "reply" && typeof popup.current?.scrollIntoView === "function") popup.current.scrollIntoView({ block: "nearest" });
    const box = content.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(place);
    ro.observe(box);
    // A short transcript keeps the box's size while the column grows at its bottom and moves the text up.
    if (column.current) ro.observe(column.current);
    return () => ro.disconnect();
  }, [mode, column, content]);

  if (mode.kind === "none") return null;
  const { quote } = mode;
  const done = () => {
    setMode(NONE);
    document.getSelection()?.removeAllRanges();
  };
  const onStartChip = actions.onStartChip;
  // In the field, waiting while the daemon makes the chip; the result counts only for the field it came from.
  const startChip = onStartChip
    ? (text: string) => {
        // A field opened again after a refusal keeps that identity (its key) and draft while the chip starts.
        const from = { kind: "reply" as const, range: mode.range, quote, ...(mode.refused ? { refused: mode.refused } : {}) };
        const settle = (r: ChipStartResult) => {
          if (r === true) {
            if (modeRef.current.kind !== "none" && modeRef.current.range === from.range) done();
            return;
          }
          setMode((m) => (m.kind === "reply" && m.range === from.range ? { ...m, chip: { pending: false, ...(typeof r === "string" && r ? { error: r } : {}) } } : m));
        };
        let result: ChipStartResult | Promise<ChipStartResult>;
        try {
          result = onStartChip(quote, text);
        } catch {
          result = false;
        }
        if (result instanceof Promise) {
          setMode({ ...from, chip: { pending: true } });
          result.then(settle, () => settle(false));
        } else if (result === true) done();
        else setMode({ ...from, chip: { pending: false, ...(typeof result === "string" && result ? { error: result } : {}) } });
      }
    : undefined;

  return (
    <div ref={popup} className={s.layer}>
      {mode.kind === "menu" ? (
        <SelectionToolbar
          onReply={() => setMode({ ...mode, kind: "reply" })}
          onStartChip={startChip ? () => startChip("") : undefined}
        />
      ) : (
        <QuoteReply
          quote={quote}
          onClose={close}
          key={mode.refused?.seq ?? 0}
          onSend={(text) => {
            const { range } = mode;
            // Refused after the field closed: it opens again with the text and why; when another field is open
            // by then (the user's now), once that one closes.
            const reopen = (error: string) => {
              const again: Mode = { kind: "reply", range, quote, refused: { text, error, seq: ++refusedSeq.current } };
              setMode((m) => {
                if (m.kind !== "reply") return again;
                if (!refusedLater.current.includes(again)) refusedLater.current.push(again);
                return m;
              });
            };
            if (actions.onReply(quote, text, reopen)) done();
          }}
          onStartChip={startChip}
          chipPending={mode.chip?.pending === true}
          chipError={mode.chip && !mode.chip.pending ? mode.chip.error : undefined}
          {...(mode.refused ? { initialText: mode.refused.text, sendError: mode.refused.error } : {})}
        />
      )}
    </div>
  );
}

// Comment mode of the HTML preview (DES-146): the state shared by the toolbar button, the bar under the toolbar and
// the layer over the page. The page's frame talks to the app only through `postMessage`: the app accepts a message
// only when its source is that frame's window and it passes `checkBridgeEvent`; it posts to the frame with `"*"` (an
// opaque origin has no name) and never anything private (the mode and the anchors the frame itself reported).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui";
import {
  checkBridgeEvent,
  COMMENT_MAX,
  commentsKey,
  modeCommand,
  newCommentId,
  revealCommand,
  useCommentsStore,
  useFileComments,
  watchCommand,
  type BridgeAnchorRect,
  type BridgeRect,
  type BridgeTarget,
  type PreviewComment,
} from "./model";
import s from "./PreviewComments.module.css";

/** The comment being written: a new one on a pick, or an existing one opened from its pin. */
export interface Draft {
  target: BridgeTarget;
  /** The comment it edits; none for a new one. */
  id?: string;
  /** The text typed so far (kept while the selection is off screen). */
  text: string;
}

const DRAFT_ID = "draft";

export interface CommentsState {
  on: boolean;
  setOn(on: boolean): void;
  comments: readonly PreviewComment[];
  draft: Draft | null;
  setDraft(d: Draft | null): void;
  rects: Readonly<Record<string, BridgeAnchorRect>>;
  key: string;
  /** The file as the tab opened it: a new comment keeps it (DES-149). */
  path: string;
  /** The comment whose chip was just clicked in the composer's queue (DES-149): its pin stands out for a moment. */
  highlight: string | null;
}

/** How long a pin stands out after its chip was clicked, ms. */
export const HIGHLIGHT_MS = 2000;

/**
 * The mode, the file's comments, the draft and where the frame says each anchor is now. `filePath` is the file as main
 * resolved it (the same file opened by another spelling of its path keeps its comments); `openPath` is the path the
 * tab was opened with (the message names it).
 */
export function usePreviewComments(frame: RefObject<HTMLIFrameElement | null>, sessionId: string, filePath: string, openPath: string): CommentsState {
  const key = commentsKey(sessionId, filePath);
  const comments = useFileComments(key);
  const [on, setOnState] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [rects, setRects] = useState<Record<string, BridgeAnchorRect>>({});
  // The pin standing out and the chip click it is for (each click gets the whole time).
  const [highlight, setHighlight] = useState<{ id: string; seq: number } | null>(null);
  // Each «ready» of the frame (a load, a new snapshot) sends the mode and the anchors again; nothing goes to the frame
  // of this file before its own «ready» (the frame may still show the previous file).
  const [readyState, setReady] = useState<{ key: string; n: number }>({ key: "", n: 0 });
  // Counts only for this file: a key change stops posting in the same render, before any effect runs.
  const ready = readyState.key === key ? readyState.n : 0;
  const keyRef = useRef(key);
  keyRef.current = key;
  // The anchors the frame was asked to follow: rects of any other id are dropped.
  const watched = useRef<Set<string>>(new Set());
  const onRef = useRef(on);
  onRef.current = on;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const setOn = useCallback((next: boolean) => {
    setOnState(next);
    if (!next) setDraft(null);
  }, []);

  // Another file: the mode and the draft go; its comments stay with it.
  useEffect(() => {
    setOnState(false);
    setDraft(null);
    setRects({});
    setHighlight(null);
    watched.current = new Set();
  }, [key]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win) return;
      const ev = checkBridgeEvent(e.data);
      if (!ev) return;
      if (ev.type === "ready") setReady((r) => ({ key: keyRef.current, n: r.key === keyRef.current ? r.n + 1 : 1 }));
      else if (ev.type === "escape") {
        if (draftRef.current) setDraft(null);
        else setOn(false);
      } else if (ev.type === "pick") {
        // Picks count only in comment mode (the page could post one itself).
        if (onRef.current) setDraft({ target: ev.target, text: "" });
      } else if (ev.type === "rects")
        setRects((prev) => {
          const next: Record<string, BridgeAnchorRect> = {};
          for (const id of watched.current) if (prev[id]) next[id] = prev[id]!;
          for (const r of ev.rects) {
            if (!watched.current.has(r.id)) continue;
            // Lost: the pin stays where it was last seen.
            // Hidden or lost: the last place it was seen is kept (a lost pin shows there; a hidden one not at all).
            const last = prev[r.id];
            next[r.id] = r.state !== "shown" && last?.rect ? { id: r.id, state: r.state, rect: last.rect } : r;
          }
          return next;
        });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frame, setOn]);

  const post = useCallback(
    (msg: unknown) => {
      try {
        frame.current?.contentWindow?.postMessage(msg, "*");
      } catch {
        // the frame went away
      }
    },
    [frame],
  );
  useEffect(() => {
    if (ready > 0) post(modeCommand(on));
  }, [on, ready, post]);
  const anchors = useMemo(() => {
    const list = comments.map((c) => ({ id: c.id, members: c.target.members }));
    if (draft && !draft.id) list.push({ id: DRAFT_ID, members: draft.target.members });
    return list;
  }, [comments, draft]);
  const anchorsKey = JSON.stringify(anchors);
  useEffect(() => {
    if (ready === 0) return;
    const list = JSON.parse(anchorsKey) as { id: string; members: BridgeTarget["members"] }[];
    watched.current = new Set(list.map((a) => a.id));
    post(watchCommand(list));
  }, [anchorsKey, ready, post]);

  // A chip clicked in the composer's queue (DES-149): once this file's frame is ready (and follows the anchor), the
  // page scrolls to it and the pin stands out. A request for another file waits for that file's preview.
  const focus = useCommentsStore((x) => x.focus);
  useEffect(() => {
    if (!focus || focus.key !== key || ready === 0 || !watched.current.has(focus.id)) return;
    post(revealCommand(focus.id));
    setHighlight({ id: focus.id, seq: focus.seq });
    useCommentsStore.getState().focusDone(focus.seq);
  }, [focus, key, ready, anchorsKey, post]);
  useEffect(() => {
    if (!highlight) return;
    const id = setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    return () => clearTimeout(id);
  }, [highlight]);

  // A comment that left (its chip removed, sent from the composer) closes its open editor; a new one's draft stays.
  useEffect(() => {
    if (draft?.id && !comments.some((c) => c.id === draft.id)) setDraft(null);
  }, [comments, draft]);

  return { on, setOn, comments, draft, setDraft, rects, key, path: openPath, highlight: highlight?.id ?? null };
}

/** Where to draw an anchor now: its live rect, nothing when it is on another slide or scrolled away, its last rect when lost. */
function placeOf(rects: Readonly<Record<string, BridgeAnchorRect>>, id: string, fallback: BridgeRect): { rect: BridgeRect; lost: boolean } | null {
  const r = rects[id];
  if (!r) return { rect: fallback, lost: false };
  if (r.state === "shown" && r.rect) return { rect: r.rect, lost: false };
  if (r.state === "lost") return { rect: r.rect ?? fallback, lost: true };
  return null;
}

const PIN = 20;
const EDITOR_W = 240;
const EDITOR_H = 112;

/**
 * The layer over the page (in the sheet, unscaled): numbered pins on their elements, the selection being commented,
 * and the small editor next to it. `scale` maps the page's CSS px to the sheet; `box` is the sheet's size.
 */
export function CommentsLayer({ state, scale, box }: { state: CommentsState; scale: number; box: { w: number; h: number } }) {
  const { t } = useTranslation();
  const { comments, draft, setDraft, rects, key, path, highlight } = state;
  const at = (r: BridgeRect) => ({ left: r.x * scale, top: r.y * scale, width: Math.max(2, r.width * scale), height: Math.max(2, r.height * scale) });
  // A selection off screen (scrolled away, another slide) hides with its editor; the typed text stays in the draft.
  const draftPlace = draft ? placeOf(rects, draft.id ?? DRAFT_ID, draft.target.rect) : null;
  // Pins of comments on the same spot sit side by side, each reachable.
  const taken = new Map<string, number>();
  const clampX = (x: number, w: number) => Math.max(0, box.w > 0 ? Math.min(x, box.w - w) : x);
  const clampY = (y: number, h: number) => Math.max(0, box.h > 0 ? Math.min(y, box.h - h) : y);
  return (
    <div className={s.layer} data-comments-layer="">
      {draftPlace && <div className={s.selection} style={at(draftPlace.rect)} data-comment-selection={draft!.target.kind} />}
      {comments.map((c, i) => {
        const place = placeOf(rects, c.id, c.target.rect);
        if (!place) return null;
        const a = at(place.rect);
        const spot = `${Math.round(a.left + a.width)}:${Math.round(a.top)}`;
        const nth = taken.get(spot) ?? 0;
        taken.set(spot, nth + 1);
        const editing = draft?.id === c.id || highlight === c.id;
        return (
          <button
            key={c.id}
            type="button"
            className={[s.pin, place.lost && s.pinLost, editing && s.pinActive].filter(Boolean).join(" ")}
            style={{ left: clampX(a.left + a.width - PIN / 2 - nth * (PIN + 2), PIN), top: clampY(a.top - PIN / 2, PIN) }}
            aria-label={t("htmlComments.pin", { n: i + 1, text: c.text })}
            title={place.lost ? t("htmlComments.lost") : c.text}
            data-comment-pin={i + 1}
            data-lost={place.lost || undefined}
            data-highlight={highlight === c.id || undefined}
            onClick={() => setDraft({ target: c.target, id: c.id, text: c.text })}
          >
            {i + 1}
          </button>
        );
      })}
      {draft && draftPlace && (
        <Editor
          key={draft.id ?? `new:${JSON.stringify(draft.target.rect)}`}
          commentKey={key}
          path={path}
          draft={draft}
          onText={(text) => setDraft({ ...draft, text })}
          onDone={() => setDraft(null)}
          style={(() => {
            const a = at(draftPlace.rect);
            const below = a.top + a.height + 6;
            const top = box.h > 0 && below + EDITOR_H > box.h ? a.top - EDITOR_H - 6 : below;
            // Never wider than the sheet (a phone scaled to a short panel is narrow).
            const w = box.w > 0 ? Math.min(EDITOR_W, box.w) : EDITOR_W;
            return { left: clampX(a.left, w), top: clampY(top, EDITOR_H), width: w };
          })()}
        />
      )}
    </div>
  );
}

function Editor({ commentKey, path, draft, onText, onDone, style }: { commentKey: string; path: string; draft: Draft; onText(text: string): void; onDone(): void; style: CSSProperties }) {
  const { t } = useTranslation();
  const text = draft.text;
  const setText = onText;
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    area.current?.focus();
  }, []);
  const store = useCommentsStore.getState;
  const save = () => {
    const v = text.trim();
    if (!v) return;
    if (draft.id) store().update(commentKey, draft.id, v);
    else store().add(commentKey, { id: newCommentId(), text: v, target: draft.target, path });
    onDone();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDone();
    } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      save();
    }
  };
  const count = draft.target.members.length;
  return (
    <div className={s.editor} style={style} role="dialog" aria-label={t(draft.id ? "htmlComments.editTitle" : "htmlComments.newTitle")} data-comment-editor={draft.id ? "edit" : "new"}>
      {draft.target.kind === "area" && <div className={s.editorMeta}>{t("htmlComments.area", { count })}</div>}
      <textarea
        ref={area}
        className={s.input}
        value={text}
        maxLength={COMMENT_MAX}
        rows={2}
        placeholder={t("htmlComments.placeholder")}
        aria-label={t("htmlComments.input")}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className={s.editorActions}>
        {draft.id && (
          <Button
            size="xs"
            variant="ghost"
            className={s.delete}
            onClick={() => {
              store().remove(commentKey, draft.id!);
              onDone();
            }}
          >
            {t("htmlComments.delete")}
          </Button>
        )}
        <span className={s.spacer} />
        <Button size="xs" variant="ghost" onClick={onDone}>
          {t("htmlComments.cancel")}
        </Button>
        <Button size="xs" variant="primary" disabled={!text.trim()} onClick={save}>
          {t(draft.id ? "htmlComments.save" : "htmlComments.add")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The bar under the toolbar in comment mode or with comments: the hint, or how many wait in the queue over the
 * session's composer (DES-149: they leave with its next message; no send button here).
 */
export function CommentsBar({ state }: { state: CommentsState }) {
  const { t } = useTranslation();
  const { on, comments } = state;
  if (!on && comments.length === 0) return null;
  return (
    <div className={s.bar} data-comments-bar="">
      <span className={s.barText}>{on && comments.length === 0 ? t("htmlComments.hint") : t("htmlComments.queued", { count: comments.length })}</span>
    </div>
  );
}

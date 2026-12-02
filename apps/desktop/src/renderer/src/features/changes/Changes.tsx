// The changes of a session (PANEL-093): the «Изменения» block of «Среда» (DESIGN-SPEC 8.1: «N файлов +A −D»,
// «Коммит») and the «Изменения» tab (8.2, screens 22): the summary with the branch, «Отменить всё» (confirmed in a
// dialog) and «Коммит» (a field with the message the session's model suggests), the files folding open to their
// unified diff; a click on a line opens the file in the text editor. POLISH-167: the summary is in the panel's header.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, GitCommitHorizontal, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { supportsChanges, type ChangedFile, type ClientError, type DiffLine, type FileDiff, type SessionChanges, type SessionMeta } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { PanelBlock } from "@/features/right-panel/RightPanel";
import { Button, Dialog, Icon } from "@/ui";
import { changesActions, splitChangePath, useChangesEntry, type ChangesEntry } from "./store";
import s from "./Changes.module.css";

const ACTIVE = new Set(["queued", "running", "waiting"]);
/** Load errors after which the session has no changes view at all. */
const NO_VIEW = new Set(["not_git_repo", "scratch_changes", "unsupported_by_daemon"]);

/**
 * A root worktree session whose branch comes with its first change of files (CHIP-112): its worktree is on a
 * detached HEAD until then.
 */
export function branchPending(session: SessionMeta): boolean {
  return session.isolation === "worktree" && !session.branch && !session.parentId && !session.scratch;
}

/** The session the changes view is for: a root session with a folder (a chip shows its «Чип» tab). */
function viewable(session: SessionMeta | undefined): session is SessionMeta {
  // A chat has no folder either (POLISH-113): no changes to load.
  return !!session && !session.scratch && !session.chat && !session.parentId;
}

/**
 * Loads the changes of `session` when it opens, after every turn (its status leaves or enters a turn), when the
 * link to the daemon comes back, and when `refresh` changes (POLISH-168: the right panel opens or closes).
 */
export function useChangesFeed(session: SessionMeta | undefined, refresh?: unknown): void {
  const client = useDaemonClient();
  const connected = useConnection().status === "connected";
  const supported = useDaemonState((st) => supportsChanges(st.protocol));
  const id = viewable(session) ? session.id : null;
  const active = session ? ACTIVE.has(session.status) : false;
  // Also when the session gets its branch (CHIP-112): the summary names it.
  const branch = session?.branch ?? null;
  useEffect(() => {
    if (id && connected && supported) void changesActions.load(client, id);
  }, [client, id, connected, supported, active, branch, refresh]);
}

/** Whether `session` has the changes block and tab: a folder in git, a daemon that knows the command. */
export function useChangesAvailable(session: SessionMeta | undefined): boolean {
  const supported = useDaemonState((st) => supportsChanges(st.protocol));
  const entry = useChangesEntry(viewable(session) ? session.id : null);
  if (!viewable(session) || !supported) return false;
  if (entry.loadError) return !NO_VIEW.has(entry.loadError.code);
  return entry.changes !== null;
}

/**
 * Whether the «Изменения» tab can be opened for `session` (CHAT-101: a click in a turn's changes): as
 * `useChangesAvailable`, but changes not loaded yet count as yes (the panel, closed, loads them once it opens).
 */
export function useChangesOpenable(session: SessionMeta | undefined): boolean {
  const supported = useDaemonState((st) => supportsChanges(st.protocol));
  const entry = useChangesEntry(viewable(session) ? session.id : null);
  if (!viewable(session) || !supported) return false;
  return entry.loadError ? !NO_VIEW.has(entry.loadError.code) : true;
}

function useErrorText(): (e: ClientError) => string {
  const { t } = useTranslation();
  return (e) => {
    const known = t(`changes.error.${e.code}`, { defaultValue: "", ...(e.params ?? {}), detail: e.detail ?? "" });
    return known || t("changes.error.other", { code: e.code });
  };
}

/** Whether «Коммит» has something to take: changes against HEAD, not against the base (PANEL-095). */
export function canCommit(changes: SessionChanges): boolean {
  return changes.uncommitted ?? changes.files.length > 0;
}

function Counts({ changes, strong }: { changes: SessionChanges; strong?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <span className={strong ? `${s.files} ${s.strong}` : s.files}>{t("changes.files", { count: changes.files.length })}</span>
      <span className={s.add}>+{changes.added}</span>
      <span className={s.del}>−{changes.deleted}</span>
    </>
  );
}

export interface ChangesBlockProps {
  session: SessionMeta;
  collapsed?: boolean;
  onToggle?(): void;
  /** «Коммит»: the tab opens with the commit field. */
  onCommit(): void;
}

/** «Изменения» of «Среда» (8.1): «N файлов +A −D» and «Коммит». */
export function ChangesBlock({ session, collapsed, onToggle, onCommit }: ChangesBlockProps) {
  const { t } = useTranslation();
  const entry = useChangesEntry(session.id);
  const errorText = useErrorText();
  const changes = entry.changes;
  const meta = changes ? `${changes.files.length} · +${changes.added} −${changes.deleted}` : undefined;
  return (
    <PanelBlock title={t("changes.block")} collapsed={collapsed} onToggle={onToggle} meta={collapsed ? meta : undefined}>
      {/* A failed refresh: its reason, not the old list as if it were current. */}
      {entry.loadError ? (
        <div className={s.muted}>{errorText(entry.loadError)}</div>
      ) : changes && changes.files.length === 0 && !canCommit(changes) ? (
        <div className={s.muted}>{t("changes.none")}</div>
      ) : (
        changes && (
          <div className={s.blockRow}>
            <Counts changes={changes} />
            <span className={s.fill} />
            <Button size="xs" disabled={ACTIVE.has(session.status) || !canCommit(changes)} onClick={onCommit}>
              {t("changes.commit")}
            </Button>
          </div>
        )
      )}
    </PanelBlock>
  );
}

/**
 * The summary of the «Изменения» tab (8.2) in the right panel's header, left of its icons (POLISH-167): «N файлов»,
 * `+A −D`, the branch, «Отменить всё» (confirmed in a dialog) and «Коммит». When the header narrows the branch gives
 * way first, then «N файлов»; the buttons stay whole («Отменить всё», then «Коммит» down to their icons, named by a
 * tooltip and `aria-label`).
 */
export function ChangesSummary({ session }: { session: SessionMeta }) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const entry = useChangesEntry(session.id);
  const [confirm, setConfirm] = useState(false);
  const fit = useSummaryFit(`${t("changes.revert")}\n${t("changes.commit")}`);
  const changes = entry.changes;
  const id = session.id;
  // The body shows why nothing is listed (a failed load, still loading); the header stays empty then.
  if (!changes || entry.loadError) return null;
  const busy = ACTIVE.has(session.status);
  const empty = changes.files.length === 0;
  const base = changes.baseLabel ?? t("changes.baseUnknown");
  return (
    <div className={s.summary} data-changes-summary="" data-words={fit.words} ref={fit.summary}>
      <div className={s.summaryInfo}>
        <span className={`${s.files} ${s.strong} ${s.summaryFiles}`}>{t("changes.files", { count: changes.files.length })}</span>
        <span className={fit.countsShown ? s.counts : `${s.counts} ${s.countsCut}`} ref={fit.counts}>
          <span className={s.add}>+{changes.added}</span>
          <span className={s.del}>−{changes.deleted}</span>
        </span>
        <span className={s.branch} title={changes.branch ?? undefined}>
          {changes.branch ?? t(branchPending(session) ? "changes.noBranchYet" : "changes.detached")}
        </span>
      </div>
      <button
        type="button"
        ref={fit.revert}
        className={s.ghost}
        aria-label={t("changes.revert")}
        title={t("changes.revert")}
        disabled={(empty && !changes.uncommitted) || busy || entry.reverting}
        onClick={() => setConfirm(true)}
      >
        <span className={s.revertIcon}>
          <Icon icon={Undo2} size={14} />
        </span>
        <span className={s.revertText}>{t("changes.revert")}</span>
      </button>
      <Button
        size="xs"
        icon={GitCommitHorizontal}
        ref={fit.commit}
        className={s.commitButton}
        aria-label={t("changes.commit")}
        title={t("changes.commit")}
        disabled={!canCommit(changes) || busy || !!entry.commit}
        onClick={() => void changesActions.startCommit(client, id)}
      >
        <span className={s.commitText}>{t("changes.commit")}</span>
      </Button>
      {/* Out of the header: its containment would hold the scrim, which covers the whole window. */}
      {confirm &&
        createPortal(
          <Dialog
            title={t("changes.revertTitle")}
            description={session.isolation === "worktree" ? t("changes.revertWorktree", { base }) : t("changes.revertFolder")}
            onClose={() => setConfirm(false)}
            actions={
              <>
                <Button onClick={() => setConfirm(false)}>{t("changes.cancel")}</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    setConfirm(false);
                    void changesActions.revert(client, id);
                  }}
                >
                  {t("changes.revertConfirm")}
                </Button>
              </>
            }
          />,
          document.body,
        )}
    </div>
  );
}

const GAP = 8;
/** A button down to its icon: 26 square. */
const ICON_BUTTON = 26;

/**
 * How much of the summary the header has room for: `words` 2 (both buttons with their words), 1 («Отменить всё» its
 * icon), 0 («Коммит» too); `counts`: `+A −D` shown whole. Measured, so the order of giving way holds for any counts:
 * the branch, «N файлов» (CSS), then the words of «Отменить всё» (the branch and «N файлов» stay gone), then the
 * counts, last the word of «Коммит»; a narrower header never shows more than a wider one. The buttons' widths with
 * their words are taken on a layout with them shown: the first one, and again when the words change.
 */
function useSummaryFit(labels: string) {
  const summary = useRef<HTMLDivElement>(null);
  const counts = useRef<HTMLSpanElement>(null);
  const revert = useRef<HTMLButtonElement>(null);
  const commit = useRef<HTMLButtonElement>(null);
  const full = useRef<{ labels: string; revert: number; commit: number } | null>(null);
  const [fit, setFit] = useState<`${0 | 1 | 2}:${boolean}`>("2:true");
  const words = Number(fit[0]) as 0 | 1 | 2;
  useLayoutEffect(() => {
    const box = summary.current;
    const el = counts.current;
    if (!box || !el || !revert.current || !commit.current) return;
    const measure = () => {
      const width = box.clientWidth;
      if (!width) return;
      // New words (another language): measured again with them shown, before the next paint.
      if (full.current?.labels !== labels) {
        full.current = null;
        if (words !== 2) return setFit("2:true");
        full.current = { labels, revert: revert.current!.offsetWidth, commit: commit.current!.offsetWidth };
      }
      const f = full.current;
      // With all words «N файлов» and the branch, at nothing, still keep their gaps; without them (CSS: gone once
      // «Отменить всё» is its icon, so they never come back on a narrower header) the counts are alone.
      const buttons = (w: 0 | 1 | 2) => (w === 2 ? f.revert : ICON_BUTTON) + (w === 0 ? ICON_BUTTON : f.commit) + 2 * GAP;
      const next =
        width >= el.offsetWidth + 2 * GAP + buttons(2) ? "2:true"
        : width >= el.offsetWidth + buttons(1) ? "1:true"
        : width >= buttons(1) ? "1:false"
        : "0:false";
      setFit(next);
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(box);
    ro?.observe(el);
    return () => ro?.disconnect();
  });
  return { summary, counts, revert, commit, words, countsShown: fit.endsWith("true") };
}

/** «Изменения» tab (8.2): the commit field, the files and the hint; its summary is in the header (`ChangesSummary`). */
export function ChangesTab({ session }: { session: SessionMeta }) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const entry = useChangesEntry(session.id);
  const errorText = useErrorText();
  const changes = entry.changes;
  const busy = ACTIVE.has(session.status);
  const id = session.id;
  const connected = useConnection().status === "connected";
  const supported = useDaemonState((st) => supportsChanges(st.protocol));
  // A failed commit or «Отменить всё» (its button is in the header, over a body that may be scrolled down): in view.
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (entry.actionError) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [entry.actionError]);

  // Edits outside a turn (the «Терминал» tab, an editor) show up: a new load each time the tab opens and each time
  // the window comes back to the front while it is open (PANEL-095).
  useEffect(() => {
    if (!connected || !supported) return;
    void changesActions.load(client, id);
    const onFocus = () => void changesActions.load(client, id);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [client, id, connected, supported]);

  // A failed refresh: its reason instead of the old list, which may no longer be true.
  if (!changes || entry.loadError) {
    return <div className={s.empty}>{entry.loadError ? errorText(entry.loadError) : t("changes.loading")}</div>;
  }
  const empty = changes.files.length === 0;
  return (
    <div className={s.tab}>
      {entry.commit && <CommitField id={id} entry={entry} busy={busy} />}
      {entry.actionError && (
        <div className={s.error} role="alert" ref={errorRef}>
          {errorText(entry.actionError)}
        </div>
      )}
      {/* A file of a turn's changes (CHAT-101) that no longer differs from the base (committed, reverted). */}
      {entry.focus && !changes.files.some((f) => f.path === entry.focus!.path) && (
        <div className={s.note}>{t("turnChanges.notInChanges", { path: entry.focus.path })}</div>
      )}
      {empty ? (
        <div className={s.empty}>{t("changes.none")}</div>
      ) : (
        changes.files.map((f, i) => (
          <FileRow
            key={f.path}
            id={id}
            root={changes.root}
            file={f}
            rev={entry.rev}
            initiallyOpen={i === 0 || entry.focus?.path === f.path}
            focus={entry.focus?.path === f.path ? entry.focus.seq : undefined}
          />
        ))
      )}
      <div className={s.hint}>
        {session.isolation === "worktree"
          ? t("changes.hintWorktree", { base: changes.baseLabel ?? t("changes.baseUnknown") })
          : t("changes.hintFolder")}
      </div>
    </div>
  );
}

function CommitField({ id, entry, busy }: { id: string; entry: ChangesEntry; busy: boolean }) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const draft = entry.commit!;
  const canCommit = !!draft.message.trim() && !draft.busy && !busy;
  return (
    <div className={s.commit}>
      {/* Its own ↵ and esc: never an answer to a permission card (an empty field is not the composer). */}
      <textarea
        data-own-keys=""
        className={s.message}
        aria-label={t("changes.messageLabel")}
        placeholder={draft.suggesting ? t("changes.suggesting") : t("changes.messagePlaceholder")}
        value={draft.message}
        rows={3}
        autoFocus
        onChange={(e) => changesActions.edit(id, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) {
            e.preventDefault();
            void changesActions.commit(client, id);
          }
          if (e.key === "Escape") changesActions.cancelCommit(id);
        }}
      />
      <div className={s.commitActions}>
        <Button size="xs" variant="ghost" onClick={() => changesActions.cancelCommit(id)}>
          {t("changes.cancel")}
        </Button>
        <Button size="xs" variant="primary" disabled={!canCommit} onClick={() => void changesActions.commit(client, id)}>
          {t("changes.commitConfirm")}
        </Button>
      </div>
    </div>
  );
}

function FileRow({ id, root, file, rev, initiallyOpen, focus }: { id: string; root: string; file: ChangedFile; rev: number; initiallyOpen: boolean; focus?: number | undefined }) {
  const [open, setOpen] = useState(initiallyOpen);
  const ref = useRef<HTMLElement>(null);
  const { dir, name } = splitChangePath(file.path);
  // A click on this file in a turn's changes (CHAT-101): open and in view.
  useEffect(() => {
    if (focus === undefined) return;
    setOpen(true);
    ref.current?.scrollIntoView?.({ block: "start" });
  }, [focus]);
  return (
    <section className={s.file} ref={ref} data-path={file.path}>
      <button type="button" className={s.fileHead} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon icon={open ? ChevronDown : ChevronRight} size={14} className={s.chevron} />
        <span className={s.path}>
          <span className={s.dir}>{dir}</span>
          <span className={s.name}>{name}</span>
        </span>
        {!file.binary && <span className={s.add}>+{file.added}</span>}
        {!file.binary && <span className={s.del}>−{file.deleted}</span>}
      </button>
      {open && <FileDiffView id={id} root={root} path={file.path} rev={rev} />}
    </section>
  );
}

function FileDiffView({ id, root, path, rev }: { id: string; root: string; path: string; rev: number }) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const errorText = useErrorText();
  const [state, setState] = useState<{ diff: FileDiff | null; error: ClientError | null }>({ diff: null, error: null });
  useEffect(() => {
    let live = true;
    client.fileDiff(id, path).then(
      (diff) => live && setState({ diff, error: null }),
      (err) => live && setState({ diff: null, error: err?.error ?? { code: "internal" } }),
    );
    return () => {
      live = false;
    };
  }, [client, id, path, rev]);
  if (state.error) return <div className={s.note}>{errorText(state.error)}</div>;
  const diff = state.diff;
  if (!diff) return <div className={s.note}>{t("changes.loading")}</div>;
  if (diff.binary) return <div className={s.note}>{t("changes.binary")}</div>;
  if (diff.hunks.length === 0) return <div className={s.note}>{t("changes.noDiff")}</div>;
  const open = () => window.agent?.openFile(`${root}/${path}`);
  return (
    <div className={s.diff} role="table" aria-label={path}>
      {diff.hunks.map((h, i) => (
        <div key={i} role="rowgroup">
          <div className={s.hunk} role="row">
            {h.header}
          </div>
          {h.lines.map((l, j) => (
            <Line key={j} line={l} onOpen={open} />
          ))}
        </div>
      ))}
      {diff.truncated && <div className={s.note}>{t("changes.truncated")}</div>}
    </div>
  );
}

function Line({ line, onOpen }: { line: DiffLine; onOpen(): void }) {
  const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
  return (
    <div className={s.line} data-kind={line.kind} role="row" onClick={onOpen}>
      <span className={s.num}>{line.old ?? ""}</span>
      <span className={s.num}>{line.new ?? ""}</span>
      <span className={s.sign}>{sign}</span>
      <span className={s.code}>{line.text}</span>
    </div>
  );
}

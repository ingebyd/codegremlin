// «Холст» of the right panel (CNV-169), connected to the daemon: the canvas files of the session's drawings root (a
// picker when there are several, an empty state with «Новый холст» when there are none), the open canvas, kept current
// by `canvasChanged` (the agent's writes, another window's edits) and by a light poll of the file (an edit outside the
// app), and the user's edits sent as operations. The screen follows an edit at once; the daemon's answer replaces it
// once no other edit of this window is under way. The frames' files are checked every two seconds: a changed page
// loads again (live) or gets a new snapshot.
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, RotateCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { CommandError, supportsCanvas, type CanvasDoc, type CanvasFileInfo, type CanvasOp } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { IconButton } from "@/ui";
import { panelActions, usePanelStore } from "@/features/right-panel/panelStore";
import { CanvasView } from "./CanvasView";
import { CanvasHeaderToolbar } from "./headerToolbar";
import { CANVAS_POLL_MS, FRAME_POLL_MS, applyLocal } from "./model";
import s from "./Canvas.module.css";

/** The name of a new canvas: `canvas.canvas.json`, else the first free `canvas-N.canvas.json`. */
export function newCanvasName(taken: readonly string[]): string {
  const set = new Set(taken);
  if (!set.has("canvas.canvas.json")) return "canvas.canvas.json";
  for (let n = 2; ; n++) if (!set.has(`canvas-${n}.canvas.json`)) return `canvas-${n}.canvas.json`;
}

/** The text of a failed canvas command. */
export function canvasErrorText(t: TFunction, err: unknown): string {
  if (!(err instanceof CommandError)) return t("canvas.errors.other", { code: "internal" });
  const { code, params } = err.error;
  if (code === "canvas_path") return t(`canvas.errors.path.${String(params?.reason ?? "missing")}` as "canvas.errors.path.missing");
  if (code === "canvas_invalid") return t("canvas.errors.canvas_invalid", { reason: String(params?.reason ?? "") });
  if (code === "canvas_version") return t("canvas.errors.canvas_version", { version: String(params?.version ?? "") });
  if (code === "canvas_too_large" || code === "canvas_failed" || code === "unsupported_by_daemon" || code === "not_connected") return t(`canvas.errors.${code}`);
  if (code === "unknown_session") return t("canvas.errors.path.session_unknown");
  return t("canvas.errors.other", { code });
}

type Loaded = { path: string; rev: string; doc: CanvasDoc };
/** The `rev` of a canvas with this window's edits not saved yet: never a file's. */
const LOCAL_REV = "local";

export function CanvasTab({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const picked = usePanelStore((x) => (x.canvas && x.canvas.sessionId === sessionId ? x.canvas.path : null));
  const [list, setList] = useState<CanvasFileInfo[] | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The folder's list failed (no canvases to show) and the open canvas's read failed (its file stays in the picker):
  // apart, so a list found does not make a broken canvas look readable.
  const [listError, setListError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [versions, setVersions] = useState<Record<string, string>>({});
  // Edits of this window still under way: an answer is taken only once none is.
  const pending = useRef(0);
  const sendChain = useRef<Promise<unknown>>(Promise.resolve());

  const refreshList = useCallback(async () => {
    try {
      const files = await client.canvasList(sessionId);
      setList(files);
      setListError(null);
      return files;
    } catch (err) {
      setList([]);
      setListError(canvasErrorText(t, err));
      return null;
    }
  }, [client, sessionId, t]);

  // Asked once connected (and again after a reconnect); an older daemon is said so.
  const connected = useConnection().status === "connected";
  const supported = useDaemonState((st) => supportsCanvas(st.protocol));
  useEffect(() => {
    setList(null);
    setLoaded(null);
    setError(null);
    setListError(null);
    if (!connected) return;
    if (!supported) {
      setList([]);
      setListError(t("canvas.errors.unsupported_by_daemon"));
      return;
    }
    void refreshList();
  }, [refreshList, connected, supported, t]);

  // The canvas shown: the one picked (the agent's, the user's), else the first of the folder.
  // A canvas gone from the folder (deleted outside the app) is not kept: the list decides.
  const path = picked && list?.some((f) => f.path === picked) ? picked : (list?.[0]?.path ?? null);

  // The canvas shown now: an answer for another one (picked away meanwhile) is dropped.
  const active = useRef<string | null>(null);
  active.current = path;
  // Bumped whenever the canvas shown is replaced (a read taken, an edit, a save's answer, a broadcast): a read asked
  // before that is older than what is shown and is dropped.
  const gen = useRef(0);
  const read = useCallback(
    async (p: string) => {
      const asked = gen.current;
      try {
        const r = await client.canvasRead(sessionId, p);
        if (active.current !== p || gen.current !== asked) return;
        if (pending.current === 0) {
          gen.current++;
          setLoaded((cur) => (cur && cur.path === r.path && cur.rev === r.rev ? cur : r));
        }
        setError(null);
      } catch (err) {
        if (active.current !== p || gen.current !== asked) return;
        setError(canvasErrorText(t, err));
      }
    },
    [client, sessionId, t],
  );

  useEffect(() => {
    if (!path || !connected || !supported) return;
    setLoaded((cur) => (cur && cur.path === path ? cur : null));
    setError(null);
    void read(path);
    // An edit outside the app (an editor, git) shows too.
    const id = setInterval(() => void read(path), CANVAS_POLL_MS);
    return () => clearInterval(id);
  }, [path, read, connected, supported]);

  // The daemon wrote the canvas (the agent, another window, this one): the new canvas, once this window's edits are done.
  const anyChange = useDaemonState((st) => (st.canvasChange && st.canvasChange.sessionId === sessionId ? st.canvasChange : null));
  const change = anyChange && anyChange.path === path ? anyChange : null;
  useEffect(() => {
    if (!change || pending.current > 0) return;
    gen.current++;
    setLoaded((cur) => (cur && cur.path === change.path && cur.rev === change.rev ? cur : { path: change.path, rev: change.rev, doc: change.doc }));
  }, [change]);
  // A canvas the picker does not know yet (made by the agent or another window): the list again.
  const knownPaths = list?.map((f) => f.path).join("\n") ?? null;
  useEffect(() => {
    if (!anyChange || knownPaths === null || knownPaths.split("\n").includes(anyChange.path)) return;
    void refreshList();
  }, [anyChange, knownPaths, refreshList]);

  // A canvas picked that the list does not know (the agent's `canvas_show` of a file made by `write`, an editor, git,
  // CNV-171): the list again, once per pick.
  const relisted = useRef<string | null>(null);
  useEffect(() => {
    if (!picked || knownPaths === null || knownPaths.split("\n").includes(picked) || relisted.current === picked) return;
    relisted.current = picked;
    void refreshList();
  }, [picked, knownPaths, refreshList]);

  // The frames' files: a version each (size and time), checked every two seconds.
  const files = loaded ? [...new Set(loaded.doc.nodes.flatMap((n) => (n.kind === "frame" ? [n.file] : [])))].sort().join("\n") : "";
  useEffect(() => {
    const api = window.agent?.htmlPreview;
    if (!api || !files) return;
    let gone = false;
    const check = async () => {
      const next: Record<string, string> = {};
      for (const f of files.split("\n")) {
        const st = await api.stat(sessionId, f).catch(() => null);
        next[f] = !st ? "error" : st.ok ? `${st.size}:${st.mtimeMs}` : `error:${st.code}`;
      }
      if (!gone) setVersions((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    };
    void check();
    const id = setInterval(() => void check(), FRAME_POLL_MS);
    return () => {
      gone = true;
      clearInterval(id);
    };
  }, [files, sessionId]);

  const onOps = useCallback(
    (ops: CanvasOp[]) => {
      if (!loaded || ops.length === 0) return;
      const p = loaded.path;
      // Not the file's version any more: whatever the daemon answers next (the saved canvas, or the file as it is
      // after a refused edit) replaces it.
      gen.current++;
      setLoaded((cur) => (cur && cur.path === p ? { ...cur, rev: LOCAL_REV, doc: applyLocal(cur.doc, ops) } : cur));
      setSaveNote(null);
      pending.current++;
      // In order: a later edit never reaches the daemon before an earlier one.
      const sent = sendChain.current.then(() => client.canvasUpdate(sessionId, p, ops));
      sendChain.current = sent.catch(() => undefined);
      sent.then(
        (r) => {
          pending.current--;
          if (pending.current === 0) {
            gen.current++;
            setLoaded((cur) => (cur && cur.path === r.path ? r : cur));
          }
        },
        (err) => {
          pending.current--;
          if (active.current !== p) return;
          setSaveNote(t("canvas.saveFailed", { reason: canvasErrorText(t, err) }));
          if (pending.current === 0) void read(p);
        },
      );
    },
    [client, loaded, read, sessionId, t],
  );

  const create = async () => {
    const name = newCanvasName(list?.map((f) => f.path) ?? []);
    try {
      await client.canvasUpdate(sessionId, name, [], { create: true });
      panelActions.pickCanvas({ sessionId, path: name });
      await refreshList();
    } catch (err) {
      setListError(canvasErrorText(t, err));
    }
  };

  const picker =
    list && list.length > 1 ? (
      <select className={s.picker} aria-label={t("canvas.pick")} value={path ?? ""} onChange={(e) => panelActions.pickCanvas({ sessionId, path: e.target.value })} data-canvas-picker="">
        {list.map((f) => (
          <option key={f.path} value={f.path}>
            {f.path}
          </option>
        ))}
      </select>
    ) : path ? (
      <span className={s.fileName} title={path}>
        {path}
      </span>
    ) : null;
  const lead = (
    <>
      {picker}
      <IconButton
        icon={RotateCw}
        size={22}
        label={t("canvas.reload")}
        title={t("canvas.reload")}
        onClick={() => {
          void refreshList();
          if (path) void read(path);
        }}
      />
      <span className={s.separator} aria-hidden="true" />
    </>
  );

  return (
    <div className={s.root} role="tabpanel" data-canvas-tab="">
      {saveNote && (
        <div className={s.note} role="alert" data-canvas-save-error="">
          {saveNote}
        </div>
      )}
      {/* A canvas that cannot be read (deleted, broken, a later format) is not shown as editable: the error, the picker. */}
      {listError ? (
        <div className={s.center} role="alert">
          {listError}
        </div>
      ) : error && path ? (
        <>
          <CanvasHeaderToolbar sessionId={sessionId}>{lead}</CanvasHeaderToolbar>
          <div className={s.center} role="alert">
            {error}
          </div>
        </>
      ) : list === null ? (
        <div className={s.center}>{t("canvas.loading")}</div>
      ) : path && !loaded ? (
        <>
          {/* The picker already (in the panel's header, POLISH-231): a canvas that does not open can be left for another. */}
          <CanvasHeaderToolbar sessionId={sessionId}>{lead}</CanvasHeaderToolbar>
          <div className={s.center}>{t("canvas.loading")}</div>
        </>
      ) : !path ? (
        <div className={s.center} data-canvas-empty="">
          <p className={s.emptyText}>{t("canvas.empty")}</p>
          <button type="button" className={s.create} onClick={() => void create()}>
            <Plus size={14} aria-hidden="true" />
            {t("canvas.create")}
          </button>
        </div>
      ) : loaded ? (
        <CanvasView key={`${sessionId}\n${loaded.path}`} sessionId={sessionId} path={loaded.path} doc={loaded.doc} versions={versions} onOps={onOps} toolbarLead={lead} />
      ) : null}
    </div>
  );
}

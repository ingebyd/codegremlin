// Shells of the «Терминал» tab (PANEL-094, DESIGN-SPEC 8.3), per session: the tabs, the open one, an error of
// the last open. The shells live in main; each has a screen here (TerminalView) that outlives the tab, so a
// shell keeps running and keeps its scrollback while the user looks elsewhere. A shell that exits (`exit`,
// its session deleted) drops its tab. Not remembered between launches: closing the window ends the shells.
import { create } from "zustand";
import type { TerminalErrorCode } from "../../../../shared/api";
import { createTerminalView, type TerminalView } from "./xtermView";

export interface ShellTab {
  id: string;
  /** The shell's name, `zsh`. */
  shell: string;
  /** Where it started: the session's folder. */
  folder: string;
  /** It is PowerShell because Git for Windows is missing (WIN-247). */
  gitMissing?: true;
}

export interface SessionShells {
  tabs: readonly ShellTab[];
  active: string | null;
  /** A shell is opening (the first one, or «+»). */
  opening: boolean;
  /** Why the last open failed; cleared by the next one that works. */
  error: { code: TerminalErrorCode; detail?: string } | null;
  /** The first shell was opened (or tried): the tab does not open one by itself again. */
  started: boolean;
}

const EMPTY: SessionShells = { tabs: [], active: null, opening: false, error: null, started: false };

export const useTerminalStore = create<{ sessions: Record<string, SessionShells> }>(() => ({ sessions: {} }));

export function useSessionShells(sessionId: string): SessionShells {
  return useTerminalStore((st) => st.sessions[sessionId] ?? EMPTY);
}

function patch(sessionId: string, f: (x: SessionShells) => Partial<SessionShells>) {
  useTerminalStore.setState((st) => {
    const cur = st.sessions[sessionId] ?? EMPTY;
    return { sessions: { ...st.sessions, [sessionId]: { ...cur, ...f(cur) } } };
  });
}

/** Screens by shell id, and the session each belongs to. */
const views = new Map<string, { view: TerminalView; sessionId: string }>();
/** Output of a shell whose screen is not made yet (it may come before `open` resolves). */
const early = new Map<string, string>();
/** Shells that exited before their screen was made: no tab for them. */
const exitedEarly = new Set<string>();
/** Opens waiting for main's answer: only then can output or an exit come for a shell with no screen yet. */
let pendingOpens = 0;
let feed: (() => void) | null = null;

/** Main's output and exits of this window's shells, listened to from the first shell on. */
function ensureFeed() {
  const api = window.agent?.terminal;
  if (feed || !api) return;
  const offData = api.onData((id, data) => {
    const entry = views.get(id);
    if (entry) entry.view.write(data, () => api.ack(id, data.length));
    else if (pendingOpens > 0) early.set(id, (early.get(id) ?? "") + data);
  });
  const offExit = api.onExit((id) => {
    if (!views.has(id) && pendingOpens > 0) exitedEarly.add(id);
    drop(id);
  });
  feed = () => {
    offData();
    offExit();
  };
}

/** A shell's tab goes (exited or closed): its screen is disposed, a neighbour becomes the open one. */
function drop(id: string) {
  early.delete(id);
  const entry = views.get(id);
  if (!entry) return;
  views.delete(id);
  entry.view.dispose();
  patch(entry.sessionId, (cur) => {
    const i = cur.tabs.findIndex((t) => t.id === id);
    const tabs = cur.tabs.filter((t) => t.id !== id);
    const active = cur.active === id ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null) : cur.active;
    return { tabs, active };
  });
}

/** Input in pieces main accepts (a large paste is one `onData`), in order. */
export const INPUT_CHUNK = 64 * 1024;
/** The pieces of one input: a boundary never splits a surrogate pair (each piece is encoded to UTF-8 on its own). */
export function inputChunks(data: string, size = INPUT_CHUNK): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < data.length) {
    let end = Math.min(i + size, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && end - i > 1 && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(data.slice(i, end));
    i = end;
  }
  return out;
}
function sendInput(id: string, data: string) {
  const api = window.agent?.terminal;
  if (!api) return;
  for (const piece of inputChunks(data)) api.write(id, piece);
}

export function terminalView(id: string): TerminalView | null {
  return views.get(id)?.view ?? null;
}

export const terminalActions = {
  /** The first shell of a session, when the tab first shows: once, however often it is asked. */
  openFirst(sessionId: string): Promise<void> {
    if (useTerminalStore.getState().sessions[sessionId]?.started) return Promise.resolve();
    return terminalActions.open(sessionId);
  },
  /** Opens a shell in the session's folder: the first by itself, more with «+». */
  async open(sessionId: string): Promise<void> {
    const api = window.agent?.terminal;
    if (!api) return;
    ensureFeed();
    patch(sessionId, () => ({ opening: true, started: true }));
    let r: Awaited<ReturnType<typeof api.open>>;
    pendingOpens++;
    try {
      r = await api.open(sessionId, 80, 24);
    } catch (err) {
      r = { ok: false, code: "spawn_failed", detail: err instanceof Error ? err.message : String(err) };
    } finally {
      pendingOpens--;
    }
    if (!r.ok) {
      const { code, detail } = r;
      patch(sessionId, () => ({ opening: false, error: { code, detail } }));
      return;
    }
    const id = r.id;
    if (exitedEarly.delete(id)) {
      early.delete(id);
      patch(sessionId, () => ({ opening: false, error: null }));
      return;
    }
    const view = createTerminalView({ onInput: (data) => sendInput(id, data), onResize: (cols, rows) => api.resize(id, cols, rows) });
    views.set(id, { view, sessionId });
    const pending = early.get(id);
    early.delete(id);
    if (pending) view.write(pending, () => api.ack(id, pending.length));
    patch(sessionId, (cur) => ({ opening: false, error: null, tabs: [...cur.tabs, { id, shell: r.shell, folder: r.folder, ...(r.gitMissing ? { gitMissing: r.gitMissing } : {}) }], active: id }));
  },
  select(sessionId: string, id: string) {
    patch(sessionId, () => ({ active: id }));
  },
  /** Closes a shell tab: the shell ends (SIGHUP), the tab goes at once. */
  close(id: string) {
    window.agent?.terminal.close(id);
    drop(id);
  },
  /** Ends every shell of a session and waits until they are gone: on Windows they hold its folder. Their tabs go as they exit. */
  async closeSession(sessionId: string): Promise<void> {
    // A shell still opening is main's already: it got that request first.
    await window.agent?.terminal.closeSession(sessionId);
  },
  /** The theme changed: every screen takes the new colors. */
  retheme() {
    for (const { view } of views.values()) view.retheme();
  },
};

/** Tests: forget every shell and the feed. */
export function resetTerminals() {
  for (const { view } of views.values()) view.dispose();
  views.clear();
  early.clear();
  exitedEarly.clear();
  pendingOpens = 0;
  feed?.();
  feed = null;
  useTerminalStore.setState({ sessions: {} });
}

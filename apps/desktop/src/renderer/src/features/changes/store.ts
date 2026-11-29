// The changes of the open session (PANEL-093, DESIGN-SPEC 8.1, 8.2): what the daemon answered to `changes`, the
// commit field and «Отменить всё» under way. Shared by the «Изменения» block of «Среда» and the «Изменения» tab;
// loaded when the session opens, after every turn and after every command.
import { create } from "zustand";
import { CommandError, type ClientError, type DaemonClient, type SessionChanges } from "@code-gremlin/client";

export interface CommitDraft {
  message: string;
  /** The user typed in the field: a suggestion that comes later does not replace it. */
  edited: boolean;
  /** The session's model writes a message. */
  suggesting: boolean;
  /** The commit is under way. */
  busy: boolean;
  /** Which opening of the field this is: a suggestion for an earlier one is dropped. */
  token: number;
}

export interface ChangesEntry {
  changes: SessionChanges | null;
  /** Why the last load failed (`not_git_repo`: the session has no changes view). */
  loadError: ClientError | null;
  loading: boolean;
  /** Goes up with every answer: open diffs load again. */
  rev: number;
  /** The commit field, open after «Коммит». */
  commit: CommitDraft | null;
  reverting: boolean;
  /** Why the last commit or «Отменить всё» failed; shown in the tab until the next command. */
  actionError: ClientError | null;
  /** A file to show in the tab (CHAT-101: a click in a turn's changes); `seq` goes up with every click. */
  focus: { path: string; seq: number } | null;
}

const EMPTY: ChangesEntry = { changes: null, loadError: null, loading: false, rev: 0, commit: null, reverting: false, actionError: null, focus: null };

export const useChangesStore = create<{ bySession: Record<string, ChangesEntry> }>(() => ({ bySession: {} }));

export function useChangesEntry(id: string | null | undefined): ChangesEntry {
  return useChangesStore((st) => (id ? st.bySession[id] : undefined) ?? EMPTY);
}

function patch(id: string, p: Partial<ChangesEntry> | ((e: ChangesEntry) => Partial<ChangesEntry>)): void {
  useChangesStore.setState((st) => {
    const cur = st.bySession[id] ?? EMPTY;
    return { bySession: { ...st.bySession, [id]: { ...cur, ...(typeof p === "function" ? p(cur) : p) } } };
  });
}

function errorOf(err: unknown): ClientError {
  return err instanceof CommandError ? err.error : { code: "internal", detail: String(err) };
}

/** Loads of a session that started: only the newest one's answer counts; a command's answer outdates them all. */
const loadSeq = new Map<string, number>();
let draftToken = 0;

/** A command's answer is newer than any load still under way. */
function outdateLoads(id: string): void {
  loadSeq.set(id, (loadSeq.get(id) ?? 0) + 1);
}

let focusSeq = 0;

export const changesActions = {
  /** The tab opens `path` folded open and scrolled to (CHAT-101). */
  focus(id: string, path: string): void {
    patch(id, { focus: { path, seq: ++focusSeq } });
  },

  async load(client: DaemonClient, id: string): Promise<void> {
    const seq = (loadSeq.get(id) ?? 0) + 1;
    loadSeq.set(id, seq);
    patch(id, { loading: true });
    try {
      const changes = await client.changes(id);
      if (loadSeq.get(id) !== seq) return;
      patch(id, (e) => ({ changes, loadError: null, loading: false, rev: e.rev + 1 }));
    } catch (err) {
      if (loadSeq.get(id) !== seq) return;
      patch(id, { loadError: errorOf(err), loading: false });
    }
  },

  /** «Коммит»: opens the field and asks the session's model for a message. */
  async startCommit(client: DaemonClient, id: string): Promise<void> {
    const open = useChangesStore.getState().bySession[id]?.commit;
    if (open) return;
    const token = ++draftToken;
    patch(id, { commit: { message: "", edited: false, suggesting: true, busy: false, token }, actionError: null });
    let message = "";
    try {
      message = await client.suggestCommitMessage(id);
    } catch {
      // No suggestion: the user writes the message.
    }
    patch(id, (e) => (e.commit?.token === token ? { commit: { ...e.commit, suggesting: false, ...(e.commit.edited ? {} : { message }) } } : {}));
  },

  edit(id: string, message: string): void {
    patch(id, (e) => (e.commit ? { commit: { ...e.commit, message, edited: true } } : {}));
  },

  cancelCommit(id: string): void {
    patch(id, { commit: null, actionError: null });
  },

  async commit(client: DaemonClient, id: string): Promise<void> {
    const draft = useChangesStore.getState().bySession[id]?.commit;
    if (!draft || draft.busy) return;
    patch(id, { commit: { ...draft, busy: true }, actionError: null });
    try {
      const { changes } = await client.commitChanges(id, draft.message);
      outdateLoads(id);
      patch(id, (e) => ({ changes, loadError: null, commit: null, rev: e.rev + 1 }));
    } catch (err) {
      patch(id, (e) => ({ actionError: errorOf(err), commit: e.commit ? { ...e.commit, busy: false } : null }));
    }
  },

  /** «Отменить всё», after the user confirmed it. */
  async revert(client: DaemonClient, id: string): Promise<void> {
    if (useChangesStore.getState().bySession[id]?.reverting) return;
    patch(id, { reverting: true, actionError: null });
    try {
      // The checkout the user saw: the daemon refuses if it moved since (PANEL-095).
      const shown = useChangesStore.getState().bySession[id]?.changes;
      const changes = await client.revertChanges(id, shown ? { base: shown.base, branch: shown.branch } : undefined);
      outdateLoads(id);
      patch(id, (e) => ({ changes, loadError: null, reverting: false, commit: null, rev: e.rev + 1 }));
    } catch (err) {
      patch(id, { reverting: false, actionError: errorOf(err) });
    }
  },
};

/** `packages/daemon/src/protocol.ts` path split for the row: the folder (muted, with its `/`) and the name. */
export function splitChangePath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { dir: "", name: path } : { dir: path.slice(0, at + 1), name: path.slice(at + 1) };
}

// The MCP servers of one session (MCP-184): a button in the row under the composer, next to the role, with a menu of
// the servers the session can get, each with a check. A chat lists the global servers (connectors too); a session in a
// folder lists the global ones for its project and the approved servers of the folder's `.mcp.json`. Not drawn in
// design.pen: it follows the role dropdown (the same button in the row, the same menu panel, a second line per server
// for where it comes from). A pick keeps the menu open: several servers in a row.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Plug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { supportsSessionMcp, type McpServerInfo } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { clippingAncestor, EDGE_GAP } from "@/features/composer/ModelMenu";
import { useDismiss } from "@/features/composer/models";
import { Icon, Menu, type MenuEntry } from "@/ui";
import cs from "@/features/composer/Composer.module.css";
import ms from "@/features/permissions/ModeMenu.module.css";

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

/** One server of the list: its key in `mcpOff` (`global:<name>`, `project:<name>`). */
export interface McpPick {
  key: string;
  name: string;
  scope: "global" | "project";
  connector?: string;
}

const pickOf = (s: McpServerInfo): McpPick => ({ key: `${s.scope}:${s.name}`, name: s.name, scope: s.scope, ...(s.connector ? { connector: s.connector } : {}) });

/**
 * The servers a session can get: in a chat every global server, in a folder those `mcp.list` marks `inSession`.
 * Null: not known yet, or a daemon that cannot turn servers off for a session (before protocol 63). Read again when
 * the global list changes, the folder changes, or `refresh` is called (a menu opening: a project server may have been
 * approved meanwhile).
 */
export function useMcpPicks(where: { chat: true } | { chat: false; cwd: string | null; configCwd?: string }): { picks: McpPick[] | null; refresh(): void } {
  const client = useDaemonClient();
  const supported = useDaemonState((x) => supportsSessionMcp(x.protocol));
  const globals = useDaemonState((x) => x.mcp.servers);
  const loaded = useDaemonState((x) => x.mcp.loaded);
  const cwd = where.chat ? null : where.cwd;
  // A chip reads its parent's `.mcp.json` (the servers it gets), as the settings list does.
  const configCwd = where.chat ? undefined : where.configCwd;
  // A project server approved or revoked changes no global entry, only a status: read the list again then (codex round 1).
  // Only which project servers there are and which wait for approval counts, not every start and stop of a turn.
  const approvals = useDaemonState((x) =>
    Object.entries(x.mcp.status)
      .filter(([, v]) => v.scope === "project")
      // A project server seen or approved (its first status may be `idle`, codex round 3), or one now waiting.
      .map(([k, v]) => `${k}\t${v.state.status === "needs_approval" ? 1 : 0}`)
      .sort()
      .join("\n"),
  );
  const [folderPicks, setFolderPicks] = useState<{ cwd: string; configCwd?: string; picks: McpPick[] } | null>(null);
  const [seq, setSeq] = useState(0);
  const refresh = useCallback(() => setSeq((n) => n + 1), []);
  useEffect(() => {
    if (!supported || cwd === null) return;
    let live = true;
    client
      .listMcpServers(cwd, configCwd)
      .then((list) => {
        if (live) setFolderPicks({ cwd, configCwd, picks: list.servers.filter((s) => s.inSession).map(pickOf) });
      })
      .catch(() => {
        // A folder gone or unreadable: no list (the button hides) rather than a wrong one.
        if (live) setFolderPicks({ cwd, configCwd, picks: [] });
      });
    return () => {
      live = false;
    };
  }, [client, supported, cwd, configCwd, globals, approvals, seq]);
  if (!supported) return { picks: null, refresh };
  // A chat gets the global servers not limited to projects (MCP-181): those are only for their projects' sessions.
  if (where.chat) return { picks: loaded ? globals.filter((s) => s.projects === undefined).map(pickOf) : null, refresh };
  if (cwd === null) return { picks: null, refresh };
  return { picks: folderPicks?.cwd === cwd && folderPicks.configCwd === configCwd ? folderPicks.picks : null, refresh };
}

const KIND_KEY = (kind: "chat" | "code") => `codeGremlin.mcpOff.${kind}`;
// Project servers are remembered per project (codex astra): a `db` of one repository is not another one's `db`.
const PROJECT_KEY = (project: string) => `codeGremlin.mcpOff.project:${project}`;

function readKeys(key: string): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeKeys(key: string, keys: readonly string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(keys));
  } catch {
    // Storage full or off: the next session starts with every server on.
  }
}

/**
 * The servers off in the last session of this kind (MCP-184): a new one starts with them off. Global servers by kind
 * (chat or folder), project servers by the project they come from (`project`, its folder; none in a chat).
 */
export function lastMcpOff(kind: "chat" | "code", project: string | null): string[] {
  const globals = readKeys(KIND_KEY(kind)).filter((k) => k.startsWith("global:"));
  return kind === "code" && project ? [...globals, ...readKeys(PROJECT_KEY(project)).filter((k) => k.startsWith("project:"))] : globals;
}

/** Remembers the choice for the next new session of this kind (and, for project servers, of this project). */
export function saveLastMcpOff(kind: "chat" | "code", project: string | null, off: readonly string[]): void {
  writeKeys(KIND_KEY(kind), off.filter((k) => k.startsWith("global:")));
  if (kind === "code" && project) writeKeys(PROJECT_KEY(project), off.filter((k) => k.startsWith("project:")));
}

/**
 * What a new session sends: the keys of the servers listed for it (codex astra: remembered keys of servers it does not
 * have would pile up). Not listed yet: every remembered key.
 */
export function mcpOffToSend(off: readonly string[], picks: readonly McpPick[] | null): string[] {
  return picks ? off.filter((k) => picks.some((p) => p.key === k)) : [...off];
}

export interface McpControl {
  button: ReactNode;
  /** The open menu, for the overlay of `ComposerColumn`. */
  menu: ReactNode;
}

export interface McpControlOptions {
  /** Null: no button (not known yet, an old daemon); empty: no button either (nothing to turn off). */
  picks: McpPick[] | null;
  /** Keys of the servers off; keys of servers not in `picks` are kept as they are. */
  off: readonly string[];
  /** Absent: the list only shows. */
  onChange?: (off: string[]) => void;
  /** Called when the menu opens (to read the list again). */
  onOpen?: () => void;
  /** A line under the list (an open session: the change applies from the next message). */
  note?: string;
  placement?: "above" | "below";
}

export function useMcpControl({ picks, off, onChange, onOpen, note, placement = "above" }: McpControlOptions): McpControl {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, menuRef, close, toggleRef);
  // The list scrolls inside the space the card leaves it (a low window, a tall draft), as the role list does (codex round 2).
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  const count = picks?.length ?? 0;
  useLayoutEffect(() => {
    const el = menuRef.current?.firstElementChild as HTMLElement | null | undefined;
    const clip = el && clippingAncestor(el);
    if (!open || !el || !clip) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const c = clip.getBoundingClientRect();
      const room = (placement === "above" ? r.bottom - c.top : c.bottom - r.top) - EDGE_GAP;
      // Always the room there is (codex astra): once capped the panel measures its own cap, not the full list, so a
      // cap set only when the list is taller would come off at the next measure. The panel's padding (4 on each side)
      // is not the list's.
      setMaxHeight(room > 0 ? Math.max(room - 8, 40) : undefined);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(clip);
    return () => ro.disconnect();
  }, [open, placement, count]);
  if (!picks || picks.length === 0) return { button: null, menu: null };
  const offSet = new Set(off);
  const on = picks.filter((p) => !offSet.has(p.key)).length;
  const active = !!onChange;
  const items: MenuEntry[] = picks.map((p) => ({
    id: p.key,
    label: p.name,
    description: p.connector ? t("mcpSession.connector") : p.scope === "project" ? t("mcpSession.folder") : t("mcpSession.global"),
    checked: !offSet.has(p.key),
    multi: true,
  }));
  const button = (
    <button
      ref={toggleRef}
      type="button"
      className={cx(cs.btn, cs.mode, !active && cs.static)}
      tabIndex={active ? undefined : -1}
      aria-haspopup={active ? "menu" : undefined}
      aria-expanded={active ? open : undefined}
      aria-label={t("mcpSession.label", { on, all: picks.length })}
      title={t("mcpSession.title")}
      onClick={
        active
          ? () =>
              setOpen((o) => {
                if (!o) onOpen?.();
                return !o;
              })
          : undefined
      }
    >
      <Icon icon={Plug} size={14} />
      <span>{on === picks.length ? t("mcpSession.button") : t("mcpSession.buttonSome", { on, all: picks.length })}</span>
      <Icon icon={ChevronDown} size={12} className={cs.chevron} />
    </button>
  );
  const menu =
    open && active ? (
      <div
        ref={menuRef}
        // Keyboard focus leaving the menu closes it, as the role menu does.
        onBlur={(e) => {
          const to = e.relatedTarget as Node | null;
          if (to && (menuRef.current?.contains(to) || toggleRef.current?.contains(to))) return;
          setOpen(false);
        }}
      >
        <Menu
          className={placement === "above" ? ms.above : ms.below}
          width={300}
          maxHeight={maxHeight}
          items={note ? [...items, { kind: "separator", id: "sep" }, { id: "note", label: note, disabled: true }] : items}
          onSelect={(key) => {
            if (key === "note") return;
            onChange(offSet.has(key) ? off.filter((k) => k !== key) : [...off, key]);
          }}
          onClose={() => {
            setOpen(false);
            toggleRef.current?.focus();
          }}
        />
      </div>
    ) : null;
  return { button, menu };
}

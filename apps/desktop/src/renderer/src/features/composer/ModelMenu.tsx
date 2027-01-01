// Model list grouped by connection (DESIGN-SPEC 7.5, 10; screen 20): a server with its models
// (context, loaded), a server that is off with a hint, then «Найти серверы снова» and
// «Добавить подключение». Highlight follows the pointer and the arrow keys, Enter picks, Escape closes.
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { KeyRound, Plus, Radar } from "lucide-react";
import type { ConnectionType } from "@code-gremlin/client";
import { useTranslation } from "react-i18next";
import { Icon } from "@/ui";
import s from "./ModelMenu.module.css";

export interface ModelMenuModel {
  id: string;
  /** Context window in tokens. */
  contextWindow: number;
  /** Known only when the server reports it. */
  loaded?: boolean;
  /** `contextWindow` is the model profile's (POLISH-066), not the server's. */
  contextFromProfile?: boolean;
  /** The daemon is loading it because it was picked (CONN-120): «Загружается…» instead of «загружена». */
  loading?: boolean;
}

export interface ModelMenuGroup {
  id: string;
  /** Connection name («llama.app»). */
  name: string;
  /** `online`: green dot, address on the right. `off`: orange dot, «сервер выключен», hint below. */
  state: "online" | "off";
  /** Address on the right of an online group (`127.0.0.1:9931`). */
  address?: string;
  models: readonly ModelMenuModel[];
  /** Line under the group header (the server is off, or lists no models). */
  hint?: string;
  /** Text on the right of an off group instead of «сервер выключен» (a cloud connection: «нет ключа»). */
  meta?: string;
  /**
   * A found server that wants a key (CONN-169): a row «oMLX найден, нужен ключ» that opens the connection form
   * with the server's type and address (`onSetupServer`).
   */
  setup?: { label: string; title?: string; server: ServerDraft };
}

/** What a new connection's form starts with: a found server's type and address. */
export interface ServerDraft {
  type: ConnectionType;
  url: string;
}

/** A model of a connection (`{connectionId, modelId}`): what the list picks. */
export interface ModelMenuRef {
  connectionId: string;
  modelId: string;
}

export interface ModelMenuProps {
  groups: readonly ModelMenuGroup[];
  /** The current choice: highlighted when the list opens. */
  selected?: ModelMenuRef | null;
  onSelect(ref: ModelMenuRef): void;
  onRediscover?(): void;
  /** «Добавить подключение» (M4): the row shows only with a handler. */
  onAddConnection?(): void;
  /** A found server's «нужен ключ» row (CONN-169): the row shows only with a handler. */
  onSetupServer?(server: ServerDraft): void;
  /** A line at the end instead of an action the daemon cannot take (POLISH-066: a daemon from before M4). */
  notice?: string;
  onClose?(): void;
  /**
   * A first row before the servers that stands for «no model of its own» («как у сессии» of the chip
   * model, CHIP-027). Highlighted on open when `selected` is null.
   */
  defaultOption?: { label: string; onSelect(): void };
  /** Where the list opens from its anchor; its height is bounded by the space on that side. */
  placement?: "above" | "below";
  className?: string;
  style?: CSSProperties;
}

/** Gap kept between the list and the edge of the card that clips it. */
export const EDGE_GAP = 12;

/** The nearest ancestor that clips its content (the chat card). */
export function clippingAncestor(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflow, overflowY } = getComputedStyle(p);
    if (overflow !== "visible" || overflowY !== "visible") return p;
  }
  return null;
}

/**
 * Keeps an open list inside the card that clips it, sideways: a list past an edge would give the card a horizontal
 * scroll. It moves (`translate`, which leaves the caller's own `transform` alone), and gets narrower only when the card
 * is narrower than the list.
 */
export function fitSideways(el: HTMLElement, clip: HTMLElement): void {
  el.style.translate = "";
  el.style.maxWidth = "";
  // Inside the borders and without the vertical scrollbar.
  const left = clip.getBoundingClientRect().left + clip.clientLeft + EDGE_GAP;
  const right = left + clip.clientWidth - 2 * EDGE_GAP;
  if (right <= left) return;
  if (el.getBoundingClientRect().width > right - left) el.style.maxWidth = `${right - left}px`;
  const r = el.getBoundingClientRect();
  const shift = r.left < left ? left - r.left : r.right > right ? right - r.right : 0;
  if (shift !== 0) el.style.translate = `${shift}px`;
}

const modelRow = (connectionId: string, modelId: string) => `model:${JSON.stringify([connectionId, modelId])}`;
const setupRow = (groupId: string) => `setup:${groupId}`;

/** «64k» from 65536 tokens. */
export function contextLabel(tokens: number): string {
  return String(Math.round(tokens / 1024));
}

export function ModelMenu({ groups, selected, onSelect, onRediscover, onAddConnection, onSetupServer, notice, onClose, defaultOption, placement = "above", className, style }: ModelMenuProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const rows = [
    ...(defaultOption ? ["action:default"] : []),
    ...groups.flatMap((g) => [...g.models.map((m) => modelRow(g.id, m.id)), ...(g.setup && onSetupServer ? [setupRow(g.id)] : [])]),
    ...(onRediscover ? ["action:rediscover"] : []),
    ...(onAddConnection ? ["action:add"] : []),
  ];
  const firstModel = rows.find((r) => r.startsWith("model:"));
  const [highlight, setHighlight] = useState<string | undefined>(selected ? modelRow(selected.connectionId, selected.modelId) : defaultOption ? "action:default" : firstModel);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  // A long list scrolls inside the space the card leaves it instead of running past the card, and a wide one moves
  // to stay inside its sides (`fitSideways`). Measured
  // again when the list changes (rediscovery) and when the card is resized.
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    const clip = el && clippingAncestor(el);
    if (!el || !clip) return;
    const measure = () => {
      fitSideways(el, clip);
      const r = el.getBoundingClientRect();
      const c = clip.getBoundingClientRect();
      const room = placement === "above" ? r.bottom - c.top - EDGE_GAP : c.bottom - r.top - EDGE_GAP;
      // scrollHeight is the full list whatever the current limit is.
      setMaxHeight(room > 0 && room < el.scrollHeight ? room : undefined);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(clip);
    return () => ro.disconnect();
  }, [placement, groups]);

  // Row keys hold a connection and a model id (any characters): the DOM id gets their index.
  const rowId = (row: string) => `${baseId}-${rows.indexOf(row)}`;
  useEffect(() => {
    if (highlight) document.getElementById(rowId(highlight))?.scrollIntoView?.({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlight]);

  const pick = (row: string) => {
    if (row.startsWith("model:")) {
      const [connectionId, modelId] = JSON.parse(row.slice("model:".length)) as [string, string];
      onSelect({ connectionId, modelId });
    }
    else if (row === "action:default") defaultOption?.onSelect();
    else if (row === "action:rediscover") onRediscover?.();
    else if (row === "action:add") onAddConnection?.();
    else if (row.startsWith("setup:")) {
      const server = groups.find((g) => setupRow(g.id) === row)?.setup?.server;
      if (server) onSetupServer?.(server);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (rows.length === 0) return;
      const at = highlight ? rows.indexOf(highlight) : -1;
      const d = e.key === "ArrowDown" ? 1 : -1;
      const next = at === -1 ? (d > 0 ? 0 : rows.length - 1) : (at + d + rows.length) % rows.length;
      setHighlight(rows[next]);
    } else if (e.key === "Enter") {
      if (highlight && rows.includes(highlight)) pick(highlight);
    } else if (e.key === "Escape") onClose?.();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const rowProps = (row: string) => ({
    id: rowId(row),
    type: "button" as const,
    role: "menuitem",
    tabIndex: -1,
    onPointerEnter: () => setHighlight(row),
    onClick: () => pick(row),
  });

  return (
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      aria-activedescendant={highlight && rows.includes(highlight) ? rowId(highlight) : undefined}
      data-stroke="line-strong"
      className={[s.menu, className].filter(Boolean).join(" ")}
      style={maxHeight ? { ...style, maxHeight, overflowY: "auto" } : style}
      onKeyDown={onKeyDown}
    >
      {defaultOption && (
        <>
          <button {...rowProps("action:default")} className={[s.row, s.action, highlight === "action:default" && s.highlighted].filter(Boolean).join(" ")}>
            {defaultOption.label}
          </button>
          <div role="separator" className={s.separator} />
        </>
      )}
      {groups.map((g) => (
        <div key={g.id} role="group" aria-label={g.name} className={s.group}>
          <div className={s.header}>
            <span className={[s.dot, g.state === "off" && s.dotOff].filter(Boolean).join(" ")} />
            <span className={s.name}>{g.name}</span>
            <span className={[s.meta, g.state === "off" && s.metaOff].filter(Boolean).join(" ")}>
              {g.state === "off" ? (g.meta ?? t("modelMenu.serverOff")) : g.address}
            </span>
          </div>
          {g.models.map((m) => {
            const row = modelRow(g.id, m.id);
            return (
              <button key={m.id} {...rowProps(row)} className={[s.row, s.model, row === highlight && s.highlighted].filter(Boolean).join(" ")}>
                <span className={s.id}>{m.id}</span>
                <span className={s.ctx} title={m.contextFromProfile ? t("profileContext.title") : undefined}>
                  {t("modelMenu.context", { value: contextLabel(m.contextWindow) })}
                </span>
                <span className={s.state}>{m.loading ? t("modelLoad.loading") : m.loaded ? t("modelMenu.loaded") : ""}</span>
              </button>
            );
          })}
          {g.setup && onSetupServer && (
            <button {...rowProps(setupRow(g.id))} title={g.setup.title} className={[s.row, s.action, setupRow(g.id) === highlight && s.highlighted].filter(Boolean).join(" ")}>
              <Icon icon={KeyRound} size={14} className={s.actionIcon} />
              {g.setup.label}
            </button>
          )}
          {g.setup && !onSetupServer && <div className={s.hint}>{g.setup.label}</div>}
          {g.hint && <div className={s.hint}>{g.hint}</div>}
        </div>
      ))}
      {(onRediscover || onAddConnection || notice) && <div role="separator" className={s.separator} />}
      {onRediscover && (
        <button {...rowProps("action:rediscover")} className={[s.row, s.action, highlight === "action:rediscover" && s.highlighted].filter(Boolean).join(" ")}>
          <Icon icon={Radar} size={14} className={s.actionIcon} />
          {t("modelMenu.rediscover")}
        </button>
      )}
      {onAddConnection && (
        <button {...rowProps("action:add")} className={[s.row, s.action, highlight === "action:add" && s.highlighted].filter(Boolean).join(" ")}>
          <Icon icon={Plus} size={14} className={s.actionIcon} />
          {t("modelMenu.addConnection")}
        </button>
      )}
      {notice && (
        <div role="note" className={[s.hint, s.notice].join(" ")}>
          {notice}
        </div>
      )}
    </div>
  );
}

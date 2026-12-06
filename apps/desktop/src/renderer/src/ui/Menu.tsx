import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Check } from "lucide-react";
import { Icon, type LucideIcon } from "./Icon";
import s from "./Menu.module.css";

export type MenuEntry =
  | {
      kind?: "item";
      id: string;
      label: string;
      icon?: LucideIcon;
      /** Key hint on the right, e.g. «↵», «⌘E». */
      shortcut?: string;
      disabled?: boolean;
      /** Red, for destructive actions («Удалить…»). */
      danger?: boolean;
      /** One of a set (the permission mode): a check on the right when true (`menuitemradio`). */
      checked?: boolean;
      /** With `checked`: one of several that may all be on (MCP-181, a multi-select): `menuitemcheckbox`. */
      multi?: boolean;
      /** A second line under the label, 11.5 text-3 (ROLE-187: what a role does, or why it is off). */
      description?: string;
      /** Tooltip of the row (ROLE-187: why a role is off). */
      hint?: string;
    }
  | { kind: "separator"; id: string };

export interface MenuProps {
  items: readonly MenuEntry[];
  onSelect(id: string): void;
  onClose?(): void;
  /** Width in px; the session menu is 236. */
  width?: number;
  /** Highlighted item on open (keyboard and hover move it). */
  initialHighlight?: string;
  className?: string;
  style?: CSSProperties;
  /**
   * Taller lists scroll inside the panel (in px). The scroll box is the list, not the stroked panel:
   * its ring sits 1px past the panel's edge and would make the panel itself overflow on both axes.
   */
  maxHeight?: number;
}

type Item = Extract<MenuEntry, { label: string }>;
const isItem = (e: MenuEntry): e is Item => e.kind !== "separator";

/**
 * A menu panel: highlight follows the pointer and the arrow keys, Enter picks, Escape closes.
 * Positioning is the caller's (DESIGN-SPEC 3.4 places the session menu under its «…» button).
 */
export function Menu({ items, onSelect, onClose, width, initialHighlight, className, style, maxHeight }: MenuProps) {
  const enabled = items.filter(isItem).filter((i) => !i.disabled);
  const [highlight, setHighlight] = useState<string | undefined>(initialHighlight);
  const ref = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const itemId = (id: string) => `${baseId}-${id}`;
  const active = highlight && enabled.some((i) => i.id === highlight) ? highlight : undefined;

  // In a scrolling list the item the keys reach (the stored value on open, then each arrow press, even
  // one back to the same item) stays in view; the pointer highlights only what it can see, so hovering
  // scrolls nothing. A new object per press reruns the effect.
  const [keyed, setKeyed] = useState(initialHighlight === undefined ? undefined : { id: initialHighlight });
  useEffect(() => {
    ref.current?.focus();
  }, []);
  useEffect(() => {
    if (maxHeight !== undefined && keyed) document.getElementById(itemId(keyed.id))?.scrollIntoView?.({ block: "nearest" });
  }, [maxHeight, keyed]);

  // After an arrow press the pointer takes the highlight back only once it really moves: a list that
  // scrolls under a still pointer sends it over events for other rows, which must not change what
  // Enter picks. The panel records where the pointer is in the capture phase, before any row sees the
  // event, wherever it is (a row, a separator, the padding), so a row compares with its last place.
  const pointer = useRef<{ x: number; y: number; held: boolean }>({ x: NaN, y: NaN, held: false });
  const track = (ev: PointerEvent) => {
    const p = pointer.current;
    if (ev.clientX !== p.x || ev.clientY !== p.y) p.held = false;
    p.x = ev.clientX;
    p.y = ev.clientY;
  };
  const hover = (id: string) => {
    if (!pointer.current.held) setHighlight(id);
  };

  const move = (delta: number) => {
    if (enabled.length === 0) return;
    const at = enabled.findIndex((i) => i.id === highlight);
    const next = at === -1 ? (delta > 0 ? 0 : enabled.length - 1) : (at + delta + enabled.length) % enabled.length;
    setHighlight(enabled[next]!.id);
    setKeyed({ id: enabled[next]!.id });
    pointer.current.held = true;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") move(1);
    else if (e.key === "ArrowUp") move(-1);
    else if (e.key === "Enter") {
      // The highlight may name an item that is disabled or gone since it was set.
      if (highlight && enabled.some((i) => i.id === highlight)) onSelect(highlight);
    }
    else if (e.key === "Escape") onClose?.();
    else return;
    e.preventDefault();
  };

  const entries = items.map((e) =>
    isItem(e) ? (
      <button
        key={e.id}
        id={itemId(e.id)}
        type="button"
        role={e.checked === undefined ? "menuitem" : e.multi ? "menuitemcheckbox" : "menuitemradio"}
        aria-checked={e.checked}
        tabIndex={-1}
        disabled={e.disabled}
        title={e.hint}
        className={[s.item, e.description !== undefined && s.twoLine, e.id === highlight && !e.disabled && s.highlighted, e.disabled && s.disabled, e.danger && s.danger]
          .filter(Boolean)
          .join(" ")}
        onPointerOver={() => !e.disabled && hover(e.id)}
        onPointerMove={() => !e.disabled && hover(e.id)}
        onClick={() => !e.disabled && onSelect(e.id)}
      >
        {e.icon && <Icon icon={e.icon} size={14} className={s.icon} />}
        {e.description !== undefined ? (
          <span className={s.text}>
            <span className={s.label}>{e.label}</span>
            <span className={s.description}>{e.description}</span>
          </span>
        ) : (
          <span className={s.label}>{e.label}</span>
        )}
        {e.shortcut && <span className={s.key}>{e.shortcut}</span>}
        {e.checked && <Icon icon={Check} size={14} className={s.icon} />}
      </button>
    ) : (
      <div key={e.id} role="separator" className={s.separator} />
    ),
  );

  return (
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      aria-activedescendant={active ? itemId(active) : undefined}
      data-stroke="line-strong"
      className={[s.menu, className].filter(Boolean).join(" ")}
      style={{ width, ...style }}
      onKeyDown={onKeyDown}
      onPointerOverCapture={track}
      onPointerMoveCapture={track}
    >
      {maxHeight === undefined ? entries : (
        <div className={s.scroll} style={{ maxHeight }}>
          {entries}
        </div>
      )}
    </div>
  );
}

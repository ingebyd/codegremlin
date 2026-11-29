// Rows «подпись слева, значение справа» of screen 5's «По умолчанию для новых сессий», also used by the
// other sections and the connection form (CONN-039; CONN-040 builds its sections from them too).
import { forwardRef, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode } from "react";
import { Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Tooltip } from "@/ui";
import s from "./SettingsRows.module.css";

/** A block with a 15 / 500 title over its rows. */
export function SettingsBlock({ title, children, id }: { title?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className={s.block} id={id}>
      {title != null && <h2 className={s.blockTitle}>{title}</h2>}
      <div className={s.rows}>{children}</div>
    </section>
  );
}

/**
 * One row: label 200 wide in text-3, then the value. A `hint` is not printed under the value (POLISH-117):
 * a muted «i» after the field shows it in a tooltip on hover and on keyboard focus. An `error` (a refused
 * value, a warning that must not hide) stays visible under the value.
 */
export function SettingsRow({
  label,
  children,
  hint,
  error,
  labelFor,
}: {
  label: ReactNode;
  children: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  labelFor?: string;
}) {
  return (
    <div className={s.row} data-stroke="line" data-edge="bottom" data-settings-row="">
      {labelFor ? (
        <label className={s.label} htmlFor={labelFor}>
          {label}
        </label>
      ) : (
        <span className={s.label}>{label}</span>
      )}
      <div className={s.value}>
        <div className={s.control}>
          {children}
          {hint != null && hint !== "" && <HintIcon>{hint}</HintIcon>}
        </div>
        {error != null && error !== false && <div className={s.below}>{error}</div>}
      </div>
    </div>
  );
}

/** Gap between the icon and its tooltip, and the least distance of the tooltip from the window's edges. */
const TIP_GAP = 6;
const TIP_EDGE = 8;

/**
 * The «i» after a field: focusable, its tooltip opens on hover and on focus and closes on leave, blur and
 * esc. The tooltip is fixed to the window so the settings card's scroll does not clip it; it stands above
 * the icon, below it only when there is no room above (POLISH-118).
 */
export function HintIcon({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const open = (hover || focus) && !dismissed;

  useLayoutEffect(() => {
    if (!open) return;
    const a = anchor.current?.getBoundingClientRect();
    const b = tip.current?.getBoundingClientRect();
    if (!a || !b) return;
    const vw = window.innerWidth;
    const left = Math.max(TIP_EDGE, Math.min(a.left + a.width / 2 - b.width / 2, vw - b.width - TIP_EDGE));
    // Above the icon (POLISH-118); below it only when the window has no room above.
    const above = a.top - TIP_GAP - b.height;
    const top = above >= TIP_EDGE ? above : a.bottom + TIP_GAP;
    setStyle({ left, top });
  }, [open]);

  const show = (set: (v: boolean) => void) => () => {
    setDismissed(false);
    set(true);
  };
  const hide = (set: (v: boolean) => void) => () => {
    set(false);
    setStyle({ visibility: "hidden" });
  };

  return (
    <span className={s.hintIcon}>
      <button
        ref={anchor}
        type="button"
        className={s.hintButton}
        data-hint=""
        aria-label={t("settingsHint.label")}
        aria-describedby={open ? id : undefined}
        onMouseEnter={show(setHover)}
        onMouseLeave={hide(setHover)}
        onFocus={show(setFocus)}
        onBlur={hide(setFocus)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            setDismissed(true);
          }
        }}
      >
        <Info size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {open && (
        <div ref={tip} className={s.hintTipBox} style={style}>
          <Tooltip className={s.hintTip}>
            <span id={id}>{children}</span>
          </Tooltip>
        </div>
      )}
    </span>
  );
}

/** A model in a value: id in mono text-1, its connection in mono text-3. */
export function ModelValue({ model, connection }: { model: string; connection?: string }) {
  return (
    <span className={s.model}>
      <span className={s.modelId}>{model}</span>
      {connection && <span className={s.modelConn}>{connection}</span>}
    </span>
  );
}

/** A plain value in 13.5 text-1. */
export function TextValue({ children }: { children: ReactNode }) {
  return <span className={s.text}>{children}</span>;
}

/**
 * A section page: padding 28 40, gap 24, title 20 / 500 (sections other than «Подключения»). `actions`
 * stand on the right of the title, as «Добавить вручную» / «Найти серверы» on screen 5.
 */
export function SettingsPage({ title, subtitle, actions, children }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className={s.page}>
      <header className={s.pageHeader}>
        <div className={s.pageHeaderText}>
          <h1 className={s.pageTitle}>{title}</h1>
          {subtitle != null && <p className={s.pageSubtitle}>{subtitle}</p>}
        </div>
        {actions}
      </header>
      {children}
    </div>
  );
}

/**
 * A text field in a row (CONN-040; the connection form's shape: 28 tall, card, stroke line-strong,
 * radius 6). `mono` for ids and numbers; `width` defaults to 360.
 */
export const SettingsInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { mono?: boolean; width?: number; invalid?: boolean }>(
  function SettingsInput({ mono, width, invalid, className, ...rest }, ref) {
    return (
      <span className={s.box} data-stroke="line-strong" data-invalid={invalid || undefined} style={width ? { width } : undefined}>
        <input ref={ref} className={[s.input, mono && s.mono, className].filter(Boolean).join(" ")} spellCheck={false} autoComplete="off" {...rest} />
      </span>
    );
  },
);

/** A text action in a row: accent, or text-2 with `quiet` («Сбросить», «Удалить»). */
export function SettingsLink({ quiet, className, type = "button", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { quiet?: boolean }) {
  return <button type={type} className={[quiet ? s.link2 : s.link, className].filter(Boolean).join(" ")} {...rest} />;
}

/** A line of error text (a failed command, a refused value). */
export function SettingsError({ children }: { children: ReactNode }) {
  return (
    <p className={s.error} role="alert">
      {children}
    </p>
  );
}

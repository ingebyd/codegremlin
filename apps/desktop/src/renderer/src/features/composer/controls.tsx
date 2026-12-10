// Controls of the composer row and the queue bar (DESIGN-SPEC 7.2-7.6). Presentational: data and
// handlers come through props, so the stand renders them with fixtures.
import { forwardRef, useEffect, useId, useState } from "react";
import { ArrowUp, ChevronDown, ChevronUp, CornerDownLeft, Folder, Pencil, Plus, ShieldCheck, ShieldOff, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PermissionMode } from "@code-gremlin/client";
import { Icon, Tooltip } from "@/ui";
import s from "./Composer.module.css";
import { ModelDot, type ModelDotState } from "./ModelDot";

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

/** «+»: attach a picture (M4, shown since POLISH-176). */
export function AttachButton({ onClick, disabled }: { onClick?(): void; disabled?: boolean }) {
  const { t } = useTranslation();
  return (
    <button type="button" className={cx(s.btn, s.attach)} aria-label={t("images.attach")} title={t("images.attach")} disabled={disabled} onClick={onClick}>
      <Icon icon={Plus} size={16} />
    </button>
  );
}

/**
 * Permission mode (7.4). With `onClick` it opens the mode menu (CONN-038); without it only shows the
 * mode (a chip follows its parent's mode: `title` says so).
 */
export const ModeLabel = forwardRef<HTMLButtonElement, { mode: PermissionMode; onClick?(): void; open?: boolean; disabled?: boolean; title?: string }>(function ModeLabel(
  { mode, onClick, open, disabled, title },
  ref,
) {
  const { t } = useTranslation();
  const bypass = mode === "bypass";
  return (
    <button
      ref={ref}
      type="button"
      className={cx(s.btn, s.mode, !onClick && s.static)}
      tabIndex={onClick ? undefined : -1}
      aria-haspopup={onClick ? "menu" : undefined}
      aria-expanded={onClick ? !!open : undefined}
      aria-label={t("modeMenu.label", { mode: t(`composer.mode.${mode}`) })}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={cx(bypass && s.bypass)}>
        <Icon icon={bypass ? ShieldOff : ShieldCheck} size={14} />
      </span>
      <span className={cx(bypass && s.bypass)}>{t(`composer.mode.${mode}`)}</span>
      <Icon icon={ChevronDown} size={12} className={s.chevron} />
    </button>
  );
});

export interface ModelButtonProps {
  /** Model id, mono. */
  model: string;
  /** Connection name («llama.app»). */
  connection: string;
  /** The model server answers; otherwise red dot and «· нет связи» (7.5, 9.2). */
  online: boolean;
  /** The dot's state (CONN-141: loaded, not loaded, loading); absent: by `online` alone. */
  dot?: ModelDotState;
  open?: boolean;
  onClick?(): void;
  /** Tooltip (POLISH-085: the model a turn under way hands over to). */
  title?: string;
}

/** «● model connection ⌄» (7.5). Without `onClick` it only shows the session's model. */
export const ModelButton = forwardRef<HTMLButtonElement, ModelButtonProps>(function ModelButton({ model, connection, online, dot, open, onClick, title }, ref) {
  const { t } = useTranslation();
  return (
    <button
      ref={ref}
      type="button"
      className={cx(s.btn, s.model, !onClick && s.static)}
      tabIndex={onClick ? undefined : -1}
      aria-haspopup={onClick ? "menu" : undefined}
      aria-expanded={onClick ? !!open : undefined}
      title={title}
      onClick={onClick}
    >
      <ModelDot state={online ? (dot ?? "online") : "offline"} />
      <span className={s.modelId}>{model}</span>
      <span className={cx(s.conn, !online && s.connOff)}>{online ? connection : t("composer.connectionOffline", { connection })}</span>
      <Icon icon={ChevronDown} size={14} className={s.chevron} />
    </button>
  );
});

/** «Выбрать модель ⌃» on accent-soft (7.5, screen 20). */
export const PickModelButton = forwardRef<HTMLButtonElement, { open?: boolean; onClick?(): void; disabled?: boolean }>(function PickModelButton(
  { open, onClick, disabled },
  ref,
) {
  const { t } = useTranslation();
  return (
    <button ref={ref} type="button" className={cx(s.btn, s.pick)} aria-haspopup="menu" aria-expanded={!!open} disabled={disabled} onClick={onClick}>
      {t("composer.pickModel")}
      <Icon icon={open ? ChevronUp : ChevronDown} size={12} />
    </button>
  );
});

/** What the send button shows (7.2). `empty` and `disabled` look the same. */
export type SendState = "empty" | "ready" | "running" | "disabled";

/**
 * `blocked` (POLISH-208): the grey button is waiting for one thing the user can give it (a project folder). It
 * stays grey, says what is missing on hover and focus, and a click asks for it instead of sending.
 */
export interface SendBlocked {
  hint: string;
  onClick(): void;
}

export function SendButton({ state, onSend, onStop, blocked }: { state: SendState; onSend?(): void; onStop?(): void; blocked?: SendBlocked }) {
  const { t } = useTranslation();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  // Escape hides the hint until the pointer or the focus comes back (codex round 1: it may cover the text).
  const [dismissed, setDismissed] = useState(false);
  const descId = useId();
  const running = state === "running";
  const ready = state === "ready";
  // Waiting for something a click can ask for: not `disabled`, which gets no hover, focus or click.
  const ask = !running && !ready && blocked ? blocked : null;
  const tip = !!ask && (hover || focus) && !dismissed;
  useEffect(() => {
    if (!tip) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDismissed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tip]);
  const label = t(running ? "composer.stop" : "composer.send");
  // One wrapper and one button in every state (codex round 1): the focus stays on it when «Стоп» turns into
  // «Отправить», and when `blocked` comes and goes.
  return (
    <span
      className={s.sendWrap}
      onMouseEnter={() => {
        setHover(true);
        setDismissed(false);
      }}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        className={cx(s.btn, s.send, running ? s.sendStop : ready ? s.sendReady : s.sendEmpty)}
        aria-label={label}
        title={ask ? undefined : label}
        // A blocked button is an action (it asks for the folder): no `aria-disabled`, the hint describes it.
        disabled={!running && !ready && !ask}
        // The hint is the button's description whenever it applies, not only while seen (codex round 2: a virtual cursor).
        aria-describedby={ask ? descId : undefined}
        data-blocked={ask ? "" : undefined}
        onFocus={() => {
          setFocus(true);
          setDismissed(false);
        }}
        onBlur={() => setFocus(false)}
        onClick={running ? onStop : ask ? ask.onClick : onSend}
      >
        {running ? <span className={s.square} /> : <Icon icon={ArrowUp} size={16} />}
      </button>
      {ask && (
        <span id={descId} hidden>
          {ask.hint}
        </span>
      )}
      {tip && (
        <Tooltip className={s.sendTip}>
          {ask.hint}
        </Tooltip>
      )}
    </span>
  );
}

export interface QueueBarProps {
  count: number;
  /** Text of the first queued message (cut to one line). */
  first: string;
  onSendNow?(): void;
  onEdit?(): void;
  onRemove?(): void;
  /** A line under the bar (REL-224): why the first message does not go by itself. */
  note?: string | undefined;
}

/** «N сообщений в очереди» over the composer (7.3). */
export function QueueBar({ count, first, onSendNow, onEdit, onRemove, note }: QueueBarProps) {
  const { t } = useTranslation();
  const buttons = [
    { icon: CornerDownLeft, label: t("composer.queue.sendNow"), on: onSendNow },
    { icon: Pencil, label: t("composer.queue.edit"), on: onEdit },
    { icon: X, label: t("composer.queue.remove"), on: onRemove },
  ];
  return (
    <div className={cx(s.queue, s.column, note && s.queueWithNote)} data-stroke="line" role="status">
      <span className={s.queueCount}>{t("composer.queue.count", { count })}</span>
      <span className={s.queueText}>{first}</span>
      {buttons.map((b) => (
        <button key={b.label} type="button" className={cx(s.btn, s.queueBtn)} aria-label={b.label} title={b.label} onClick={b.on}>
          <Icon icon={b.icon} size={15} />
        </button>
      ))}
      {note && <span className={s.queueNote}>{note}</span>}
    </div>
  );
}

/** «Выбрать папку ⌄» in the row under the composer (7.6, GUI-031), or the picked folder's name. */
/** `highlight` (POLISH-208): a send without a folder points here until one is picked. */
export function FolderButton({ label, onClick, disabled, highlight }: { label?: string; onClick?(): void; disabled?: boolean; highlight?: boolean }) {
  const { t } = useTranslation();
  return (
    // The name may be cut in a narrow chat: the full one on hover.
    <button
      type="button"
      className={cx(s.btn, s.folder, highlight && s.folderHighlight)}
      title={label}
      disabled={disabled}
      data-highlight={highlight ? "" : undefined}
      onClick={onClick}
    >
      <Icon icon={Folder} size={14} />
      <span className={s.folderLabel}>{label ?? t("composer.pickFolder")}</span>
      <Icon icon={ChevronDown} size={12} />
    </button>
  );
}

/** «⌘↵» before «Начать» (screen 4). */
export function KeyHint({ children }: { children: string }) {
  return <span className={s.keyHint}>{children}</span>;
}

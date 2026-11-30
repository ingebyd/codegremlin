// New session in a project (DESIGN-SPEC 11.1, screen 4): heading, fields «label on the left, value
// on the right», then the composer with «Начать». Fills the chat body under the header.
import { forwardRef, type ReactNode } from "react";
import { ChevronDown, Folder, ShieldCheck, ShieldOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PermissionMode } from "@code-gremlin/client";
import { Icon } from "@/ui";
import s from "./NewSessionForm.module.css";
import { ModelDot, type ModelDotState } from "./ModelDot";

export interface NewSessionFormProps {
  title: string;
  subtitle?: string;
  /** `Field` rows. */
  fields: ReactNode;
  composer: ReactNode;
}

export function NewSessionForm({ title, subtitle, fields, composer }: NewSessionFormProps) {
  return (
    <div className={s.body}>
      <div className={s.column}>
        <div className={s.heading}>
          <h1 className={s.title}>{title}</h1>
          {subtitle && <p className={s.sub}>{subtitle}</p>}
        </div>
        <div className={s.fields}>{fields}</div>
        {composer}
      </div>
    </div>
  );
}

/** One row: label 150 wide, value line, hint under it. */
export function Field({ label, children, hint, hintError }: { label: string; children: ReactNode; hint?: string; hintError?: boolean }) {
  return (
    <div className={s.field} data-stroke="line" data-edge="top">
      <span className={s.label}>{label}</span>
      <div className={s.value}>
        <div className={s.line}>{children}</div>
        {hint && <span className={[s.hint, hintError && s.hintError].filter(Boolean).join(" ")}>{hint}</span>}
      </div>
    </div>
  );
}

/** Project value: folder icon, name, path (mono), «Выбрать папку» link on the right. */
export function ProjectValue({ name, path, onPickFolder }: { name: string; path: string; onPickFolder?(): void }) {
  const { t } = useTranslation();
  return (
    <>
      <span className={s.icon}>
        <Icon icon={Folder} size={15} />
      </span>
      <span className={s.name}>{name}</span>
      <span className={s.path}>{path}</span>
      <button type="button" className={s.link} onClick={onPickFolder}>
        {t("composer.pickFolder")}
      </button>
    </>
  );
}

/** Model value: dot, then «model connection ⌄» (13, mono). Without the dot for the chip model. */
export const ModelValue = forwardRef<
  HTMLButtonElement,
  /** `state`: the dot's state (CONN-141); absent: red when `online` is false, else green. */
  { model: string; connection: string; online?: boolean; state?: ModelDotState; dot?: boolean; onClick?(): void }
>(function ModelValue(
  { model, connection, online, state, dot = true, onClick },
  ref,
) {
  return (
    <>
      {dot && <ModelDot state={online === false ? "offline" : (state ?? "online")} />}
      <button
        ref={ref}
        type="button"
        className={[s.dropdown, !onClick && s.static].filter(Boolean).join(" ")}
        tabIndex={onClick ? undefined : -1}
        aria-haspopup={onClick ? "menu" : undefined}
        onClick={onClick}
      >
        <span className={s.model}>{model}</span>
        <span className={s.conn}>{connection}</span>
        <Icon icon={ChevronDown} size={13} className={s.chevron} />
      </button>
    </>
  );
});

/** «как у сессии» of the chip model (CHIP-027, not drawn in design.pen): text 14 and ⌄, like the mode. */
export const ChipModelDefault = forwardRef<HTMLButtonElement, { label: string; onClick?(): void }>(function ChipModelDefault({ label, onClick }, ref) {
  return (
    <button ref={ref} type="button" className={s.dropdown} aria-haspopup="menu" onClick={onClick}>
      <span className={s.mode}>{label}</span>
      <Icon icon={ChevronDown} size={13} className={s.chevron} />
    </button>
  );
});

/** Mode value: shield 15, «Авто ⌄» 14. With `onClick` the dropdown opens the mode menu (CONN-038). */
export const ModeValue = forwardRef<HTMLButtonElement, { mode: PermissionMode; onClick?(): void; open?: boolean }>(function ModeValue({ mode, onClick, open }, ref) {
  const { t } = useTranslation();
  const bypass = mode === "bypass";
  const label = (
    <>
      <span className={[s.mode, bypass && s.bypass].filter(Boolean).join(" ")}>{t(`composer.mode.${mode}`)}</span>
      <Icon icon={ChevronDown} size={13} className={s.chevron} />
    </>
  );
  return (
    <>
      <span className={[s.icon, bypass && s.bypass].filter(Boolean).join(" ")}>
        <Icon icon={bypass ? ShieldOff : ShieldCheck} size={15} />
      </span>
      {onClick ? (
        <button
          ref={ref}
          type="button"
          className={s.dropdown}
          aria-haspopup="menu"
          aria-expanded={!!open}
          aria-label={t("modeMenu.label", { mode: t(`composer.mode.${mode}`) })}
          onClick={onClick}
        >
          {label}
        </button>
      ) : (
        <span className={[s.dropdown, s.static].join(" ")}>{label}</span>
      )}
    </>
  );
});

/** Plain text value next to a control (the «Ветка» toggle label); a click on it acts as the control. */
export function ValueText({ children, onClick }: { children: ReactNode; onClick?(): void }) {
  return (
    <span className={s.name} onClick={onClick}>
      {children}
    </span>
  );
}

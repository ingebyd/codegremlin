import s from "./Toggle.module.css";

export interface ToggleProps {
  checked: boolean;
  onChange(checked: boolean): void;
  label: string;
  disabled?: boolean;
  /** Stand only: show the keyboard-focus look without focus. */
  "data-force-state"?: "focus";
}

export function Toggle({ checked, onChange, label, disabled, "data-force-state": forceState }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-checked={checked}
      data-force-state={forceState}
      data-stroke=""
      className={s.toggle}
      onClick={() => onChange(!checked)}
    >
      <span className={s.knob} />
    </button>
  );
}

// The mode dropdown under the composer (DESIGN-SPEC 7.4, CONN-038): the button goes into the composer
// row, the menu into the composer column's overlay (it opens above the box, like the model list).
import { useCallback, useRef, useState, type ReactNode, type Ref } from "react";
import { CommandError, type PermissionMode } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { ModeLabel } from "@/features/composer/controls";
import { useDismiss } from "@/features/composer/models";
import { setPermissionError } from "./errors";
import { ModeMenu } from "./ModeMenu";

export interface ModeControl {
  button: ReactNode;
  /** The open menu, for the overlay of `ComposerColumn` (or a positioned wrapper). */
  menu: ReactNode;
}

/**
 * A mode button with its menu. `onChange` absent: the mode only shows (a chip follows its parent).
 * `placement`: the menu opens above the composer or below a form field.
 */
export function useModeControl(mode: PermissionMode, onChange: ((mode: PermissionMode) => void) | undefined, opts: { disabled?: boolean; placement?: "above" | "below"; title?: string; render?: (props: { open: boolean; toggle(): void; ref: Ref<HTMLButtonElement> }) => ReactNode } = {}): ModeControl {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, menuRef, close, toggleRef);
  const active = !!onChange && !opts.disabled;
  const toggle = () => setOpen((o) => !o);
  const button = opts.render ? (
    opts.render({ open: open && active, toggle, ref: toggleRef })
  ) : (
    <ModeLabel ref={toggleRef} mode={mode} open={open && active} onClick={onChange ? toggle : undefined} disabled={opts.disabled} title={opts.title} />
  );
  const menu =
    open && active ? (
      <div
        ref={menuRef}
        // Keyboard focus leaving the menu closes it: it must not stay over the transcript (a card).
        onBlur={(e) => {
          const to = e.relatedTarget as Node | null;
          if (to && (menuRef.current?.contains(to) || toggleRef.current?.contains(to))) return;
          setOpen(false);
        }}
      >
        <ModeMenu
          mode={mode}
          placement={opts.placement}
          onSelect={(m) => {
            setOpen(false);
            toggleRef.current?.focus();
            // The same mode again is sent too: after `save_failed` it saves the mode the daemon holds.
            onChange(m);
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

/**
 * Whether the daemon knows permission modes (POLISH-065): a daemon without permission rules in `init` (from
 * before CONN-037) ignores the mode and runs every session in Bypass, so the GUI shows Bypass, not a choice.
 * Until the first `init` nothing is known yet: the modes show as usual.
 */
export function useDaemonKnowsModes(): boolean {
  return useDaemonState((st) => st.protocol === null || st.permissionRules !== null);
}

/** The mode of an open root session: changes it in the daemon (its chips follow); a failure is a line under the composer. */
export function useSessionModeChange(sessionId: string): (mode: PermissionMode) => void {
  const client = useDaemonClient();
  return useCallback(
    (mode: PermissionMode) => {
      setPermissionError(sessionId, null);
      client.setPermissionMode(sessionId, mode).catch((e: unknown) => {
        const status = client.getState().sessions.find((x) => x.id === sessionId)?.status;
        const error = e instanceof CommandError ? e.error : { code: "internal" as const, detail: String(e) };
        setPermissionError(sessionId, { command: "setPermissionMode", error, status });
      });
    },
    [client, sessionId],
  );
}

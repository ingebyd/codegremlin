// The permission card and the mode of the open session, connected to the daemon client (CONN-038).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, type PermissionDecision, type PermissionRequest } from "@code-gremlin/client";
import { useDaemonClient, useSession } from "@code-gremlin/client/react";
import cs from "@/features/composer/Composer.module.css";
import type { PermissionActions } from "./PermissionCard";
import { setPermissionError, usePermissionErrors } from "./errors";
import { permissionErrorText } from "./text";

const asError = (e: unknown) => (e instanceof CommandError ? e.error : { code: "internal" as const, detail: String(e) });

/**
 * Answers of the open session's pending request: one at a time (the buttons wait while it is on its
 * way), failures go to the line under the composer. Null while nothing is pending.
 */
export function usePermissionActions(sessionId: string): PermissionActions | null {
  const client = useDaemonClient();
  const session = useSession(sessionId);
  const request = session?.status === "waiting" ? session.permissionRequest : undefined;
  const [sending, setSending] = useState<string | null>(null);
  const requestId = request?.id;
  const onReply = useCallback(
    (decision: PermissionDecision) => {
      if (!requestId || sending === requestId) return;
      setSending(requestId);
      setPermissionError(sessionId, null);
      client.permissionReply(sessionId, requestId, decision).then(
        () => setSending((cur) => (cur === requestId ? null : cur)),
        (e: unknown) => {
          setSending((cur) => (cur === requestId ? null : cur));
          const status = client.getState().sessions.find((x) => x.id === sessionId)?.status;
          setPermissionError(sessionId, { command: "permissionReply", error: asError(e), status });
        },
      );
    },
    [client, sessionId, requestId, sending],
  );
  return useMemo(() => (requestId ? { requestId, onReply, busy: sending === requestId } : null), [requestId, onReply, sending]);
}

/**
 * Whether a key event comes from a place that types text: any input (the rename field handles its own
 * ↵ and Esc), the composer with text in it, an editable element. Only the empty composer is free.
 */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) return true;
  if (target instanceof HTMLTextAreaElement) return target.value.trim() !== "";
  return target.isContentEditable;
}

/** The card in the open view: the transcript stays mounted but inert under the settings, and its card is not there. */
function liveCard(): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>("[data-permission-card]")].find((x) => !x.closest("[inert]")) ?? null;
}

/** The card is on screen in full: ↵ never allows a request the user cannot see (scrolled away, not loaded). */
function cardVisible(): boolean {
  const el = liveCard();
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.height <= 0) return false;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) {
      const box = p.getBoundingClientRect();
      if (r.top < box.top - 1 || r.bottom > box.bottom + 1) return false;
    }
  }
  return r.top >= -1 && r.bottom <= window.innerHeight + 1;
}

/**
 * Keys of the open session's card (DESIGN-SPEC 5.3): ↵ allows a normal request once, Esc denies any
 * request. A dangerous request has no Enter: it is allowed by a click only; nor does a normal one
 * whose command the row does not show in full until it is opened, nor a card that is not on screen in
 * full. The keys act while the focus is not in a field (the empty composer counts as free) and
 * nothing else takes them (buttons, menus, dialogs).
 */
export function usePermissionKeys(request: Pick<PermissionRequest, "dangerous"> | undefined, actions: PermissionActions | null) {
  const latest = useRef({ request, actions });
  latest.current = { request, actions };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { request: r, actions: a } = latest.current;
      if (!r || !a || a.busy || e.defaultPrevented || e.repeat || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key !== "Enter" && e.key !== "Escape") return;
      if (typing(e.target)) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      // A box with keys of its own (the reply to selected text, POLISH-079): its ↵ and esc are its. While the
      // bar over selected text is up the user works with the selection, wherever the focus is: no keys either.
      if (target?.closest("[data-own-keys]") || document.querySelector("[data-selection-menu]")) return;
      // An open tooltip that Esc closes (the web shield, POLISH-184) takes Esc first.
      if (e.key === "Escape" && document.querySelector("[data-escape-first]")) return;
      // A focused button or menu gets its own Enter; Esc of a menu or dialog closes it.
      if (target?.closest("button, a, [role=button], [role=menu], [role=dialog], [role=listbox]") && !(target instanceof HTMLTextAreaElement)) return;
      if (e.key === "Enter" && r.dangerous) return;
      // A part of the command is not shown: ↵ waits until the user opened it (a click still allows).
      // An open menu may cover the card: ↵ waits until it is closed.
      if (e.key === "Enter" && (document.querySelector("[data-permission-hidden]") || document.querySelector("[role=menu]") || !cardVisible())) return;
      // Esc denies only a card that is there (a request whose transcript did not load yet stays).
      // A card under the settings (inert) takes no keys: Esc there leaves the settings.
      if (!liveCard()) return;
      e.preventDefault();
      e.stopPropagation();
      a.onReply(e.key === "Enter" ? "once" : "deny");
    };
    // Capture: the empty composer would otherwise take ↵ as «send» (and send nothing).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/** The line under the composer when an answer or a mode change failed. */
export function PermissionErrorLine({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const r = usePermissionErrors((x) => x.errors.get(sessionId));
  if (!r) return null;
  return (
    <div className={cs.error} role="alert">
      {permissionErrorText(t, r.command, r.error)}
    </div>
  );
}

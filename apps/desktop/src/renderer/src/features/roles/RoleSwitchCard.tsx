// The agent's request to work as a role with more rights (ROLE-198, SPEC 6.18): the frame of a normal permission
// request with «Агент предлагает стать Кодером», the agent's reason under it, «Нет» and «Да». No «Всегда»: each switch
// is asked. Presentational: the connected transcript gives `onReply` (RoleSwitchActionsContext), a card with none
// has its buttons off.
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import type { RoleSwitchDecision, RoleSwitchRequest } from "@code-gremlin/client";
import { Button } from "@/ui";
import ps from "@/features/permissions/PermissionCard.module.css";
import s from "./RoleSwitchCard.module.css";
import { useRoleName } from "./roles";
import { roleSwitchOffer } from "./roleSwitchText";

export interface RoleSwitchCardProps {
  request: Pick<RoleSwitchRequest, "to" | "reason" | "source">;
  onReply?(decision: RoleSwitchDecision): void;
  /** An answer is on its way: the buttons wait for the daemon. */
  busy?: boolean;
  /** Why the last answer failed. */
  error?: string;
}

export function RoleSwitchCard({ request, onReply, busy, error }: RoleSwitchCardProps) {
  const { t } = useTranslation();
  const name = useRoleName();
  const off = !onReply || busy;
  // The daemon's ask from the user's words (ROLE-204): no agent behind it, its reason is the words that asked.
  const words = request.source === "words";
  const reason = request.reason && (words ? t("roleWords.reason", { words: request.reason }) : request.reason);
  return (
    <div className={`${ps.row} ${s.card}`} data-stroke="" role="group" aria-label={t(words ? "roleWords.label" : "roleSwitch.label")} data-role-switch-card="">
      <span className={`${ps.dot} ${s.dot}`} />
      <div className={s.text}>
        <span className={s.offer}>{roleSwitchOffer(t, request.to, name, words)}</span>
        {reason && <span className={s.reason}>{reason}</span>}
      </div>
      <div className={s.buttons}>
        <Button variant="ghost" size="compact" disabled={off} onClick={() => onReply?.("no")}>
          {t("roleSwitch.no")}
        </Button>
        <Button variant="soft" size="compact" disabled={off} onClick={() => onReply?.("yes")}>
          {t("roleSwitch.yes")}
        </Button>
      </div>
      {error && (
        <div className={s.error} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** What the connected transcript lets the open session's card do. */
export interface RoleSwitchActions {
  /** The request the card shows (an older card is inert). */
  requestId: string;
  onReply(decision: RoleSwitchDecision): void;
  busy: boolean;
  error?: string;
}

export const RoleSwitchActionsContext = createContext<RoleSwitchActions | null>(null);

/** The card of a transcript item, wired to the context when it is the pending request. */
export function RoleSwitchItem({ request }: { request: RoleSwitchRequest }) {
  const actions = useContext(RoleSwitchActionsContext);
  const live = actions?.requestId === request.id ? actions : null;
  return <RoleSwitchCard request={request} {...(live ? { onReply: live.onReply, busy: live.busy, ...(live.error ? { error: live.error } : {}) } : {})} />;
}

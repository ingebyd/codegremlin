// Texts of the agent's role switch request (ROLE-198): the card's offer and the sidebar's line while it waits.
import type { TFunction } from "i18next";
import { ROLE_IDS, type RoleId } from "@code-gremlin/client";

const known = (id: RoleId) => (ROLE_IDS as readonly string[]).includes(id);

/**
 * «Агент предлагает стать Кодером» (the role in the instrumental case, known roles only), or «… роль «X»» with the
 * daemon's name of a role this app does not know.
 */
export function roleSwitchOffer(t: TFunction, to: RoleId, name: (id: RoleId) => string, words = false): string {
  // Asked by the daemon from the user's own words (ROLE-204): «Стать Кодером по вашей просьбе?».
  const key = words ? "roleWords" : "roleSwitch";
  return known(to) ? t(`${key}.offer`, { role: t(`roleSwitch.as.${to}`) }) : t(`${key}.offerOther`, { role: name(to) });
}

/** The sidebar's line while the session waits for the answer: «Ждёт ответа: стать Кодером». */
export function roleSwitchRecap(t: TFunction, to: RoleId, name: (id: RoleId) => string): string {
  return known(to) ? t("roleSwitch.recap", { role: t(`roleSwitch.as.${to}`) }) : t("roleSwitch.recapOther", { role: name(to) });
}

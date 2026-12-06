// Session roles in the GUI (ROLE-187, SPEC 6.18): which roles a session of a kind may pick, which are off for a small
// model, the name and description in the UI's language. The roles come from the daemon (`init.roles`, protocol 46);
// a daemon before that has none and the GUI shows no role.
import { useTranslation } from "react-i18next";
import { ROLE_MIN_WINDOW, supportsRoles, type RoleId, type RoleInfo, type RoleSessionKind, type SessionMeta } from "@code-gremlin/client";
import { useDaemonState } from "@code-gremlin/client/react";

/** The daemon's default window for a model that names none (`DEFAULT_CONTEXT_WINDOW`): the daemon's role check uses it. */
const DEFAULT_WINDOW = 32768;

/** The roles of the daemon, in picker order; null with a daemon before protocol 46 (no roles there). */
export function useRoles(): readonly RoleInfo[] | null {
  return useDaemonState((st) => (supportsRoles(st.protocol) ? st.roles : null));
}

/** The kind of a session for its roles, as the daemon reckons it (`sessionKindOf`). */
export function sessionKind(meta: Pick<SessionMeta, "chat" | "scratch" | "parentId">): RoleSessionKind {
  if (meta.chat) return "chat";
  if (meta.parentId !== null) return "chip";
  return meta.scratch ? "scratch" : "code";
}

/** The roles a session of `kind` can have. */
export function rolesFor(roles: readonly RoleInfo[], kind: RoleSessionKind): RoleInfo[] {
  return roles.filter((r) => r.kinds.includes(kind));
}

/** The role a session of `kind` starts with (and falls back to). */
export function baseRoleOf(roles: readonly RoleInfo[], kind: RoleSessionKind): RoleId | null {
  return roles.find((r) => r.defaultFor.includes(kind))?.id ?? null;
}

/**
 * Whether `role` is off on a model with `window` tokens: a role for large models below `ROLE_MIN_WINDOW`. A model of
 * unknown window (`undefined`) turns nothing off: the daemon has the last word.
 */
export function offForWindow(role: RoleInfo, window: number | undefined): boolean {
  if (!role.largeModel || window === undefined) return false;
  return (window > 0 ? window : DEFAULT_WINDOW) < ROLE_MIN_WINDOW;
}

/** The role's name and description in the UI's language. */
export function useRoleText(): (role: RoleInfo) => { name: string; description: string } {
  const { i18n } = useTranslation();
  const lang = i18n.language?.startsWith("ru") ? "ru" : "en";
  return (role) => ({ name: role.name[lang], description: role.description[lang] });
}

/** The name of role `id` in the UI's language; the id itself when the daemon did not list it. */
export function useRoleName(): (id: RoleId) => string {
  const text = useRoleText();
  const roles = useDaemonState((st) => st.roles);
  return (id) => {
    const role = roles?.find((r) => r.id === id);
    return role ? text(role).name : id;
  };
}

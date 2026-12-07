// The role of an open session (ROLE-187): the dropdown next to the mode under its composer, the line of a failed
// change under it, the transcript bar of a change. A daemon before protocol 46 has no roles: nothing shows.
import { useCallback } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { CommandError, type ClientError, type DaemonClient, type RoleChangeReason, type RoleId, type SessionModelRef } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useSession } from "@code-gremlin/client/react";
import cs from "@/features/composer/Composer.module.css";
import { profileContext, useModelCatalog } from "@/features/composer/catalog";
import cps from "@/features/compaction/Compaction.module.css";
import { useRoleControl, type RoleControl } from "./RoleControl";
import { baseRoleOf, rolesFor, sessionKind, useRoleName, useRoles } from "./roles";

/**
 * Role changes of open sessions: the latest failed one of each session (a line under its composer until the next
 * change) and the sessions with a change on its way. Nothing is sent while one is: a turn must not run in the old
 * role after the change was refused (codex round 1).
 */
export const useRoleChange = create<{ errors: ReadonlyMap<string, ClientError>; changing: ReadonlySet<string> }>(() => ({ errors: new Map(), changing: new Set() }));

export function setRoleError(sessionId: string, error: ClientError | null) {
  const cur = useRoleChange.getState().errors;
  if (!error && !cur.has(sessionId)) return;
  const next = new Map(cur);
  if (error) next.set(sessionId, error);
  else next.delete(sessionId);
  useRoleChange.setState({ errors: next });
}

function setRoleChanging(sessionId: string, on: boolean) {
  const cur = useRoleChange.getState().changing;
  if (cur.has(sessionId) === on) return;
  const next = new Set(cur);
  if (on) next.add(sessionId);
  else next.delete(sessionId);
  useRoleChange.setState({ changing: next });
}

/** The latest role request of each session: only its answer counts (an earlier pick's failure is old news). */
const latestRequest = new Map<string, number>();
let requests = 0;

/** Asks the daemon for role `role` of session `sessionId`; a failure of the latest request is a line under the composer. */
export function changeRole(client: DaemonClient, sessionId: string, role: RoleId): void {
  const seq = ++requests;
  latestRequest.set(sessionId, seq);
  setRoleError(sessionId, null);
  setRoleChanging(sessionId, true);
  const latest = () => latestRequest.get(sessionId) === seq;
  client.setRole(sessionId, role).then(
    () => {
      if (latest()) setRoleChanging(sessionId, false);
    },
    (e: unknown) => {
      if (!latest()) return;
      setRoleChanging(sessionId, false);
      setRoleError(sessionId, e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });
    },
  );
}

/**
 * The role dropdown of session `sessionId`; null when it has nothing to pick: an old daemon, or one role for its kind.
 * The role shown is the pending one when a change waits for the turn under way (its tooltip says so).
 */
export function useSessionRole(sessionId: string): RoleControl | null {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const session = useSession(sessionId);
  const connected = useConnection().status === "connected";
  const allRoles = useRoles();
  const catalog = useModelCatalog();
  const profiles = useDaemonState((st) => st.profiles.list);
  const roleName = useRoleName();
  const kind = session ? sessionKind(session) : "code";
  const roles = allRoles ? rolesFor(allRoles, kind) : [];
  const role: RoleId = session?.pendingRole ?? session?.role ?? (allRoles ? baseRoleOf(allRoles, kind) : null) ?? "coder";
  // The daemon checks a role against the model the next turn runs on: a pending one if any, else the session's.
  // A model its server does not list now (offline) still has its profile's window, which the daemon goes by.
  const windowOf = (ref: SessionModelRef) => catalog.find(ref)?.model.contextWindow ?? profileContext(profiles, ref.connectionId, ref.modelId);
  const window = session?.pendingModel ? windowOf(session.pendingModel) : (session?.context?.window ?? (session ? windowOf(session.model) : undefined));
  // A coming role the agent asked for (ROLE-198) says why: «Со следующего хода: Ревьюер (агент: причина)».
  const pending = session?.pendingRole && session.pendingRole !== session.role ? session.pendingRole : undefined;
  const pendingTitle = pending
    ? session?.pendingRoleReason
      ? t("roleSwitch.pending", { role: roleName(pending), reason: session.pendingRoleReason })
      : t("roles.pending", { role: roleName(pending) })
    : undefined;
  const change = useCallback((next: RoleId) => changeRole(client, sessionId, next), [client, sessionId]);
  const control = useRoleControl({
    roles,
    role,
    window,
    onChange: connected ? change : undefined,
    title: pendingTitle,
  });
  if (!session || !allRoles || roles.length <= 1) return null;
  return control;
}

/** Why a role change failed (codes from the daemon). */
export function roleErrorText(t: TFunction, error: ClientError): string {
  const reason = error.code === "role_unavailable" ? error.params?.reason : undefined;
  if (reason === "small_model") return t("roles.error.small_model");
  if (reason === "session_kind") return t("roles.error.session_kind");
  switch (error.code) {
    case "unknown_role":
    case "save_failed":
    case "unknown_session":
    case "shutting_down":
    case "not_connected":
    case "connection_lost":
      return t(`roles.error.${error.code}`);
    default:
      return t("roles.error.other", { code: error.code });
  }
}

/** Why `create` refused the picked role (the model changed since the pick, say); null for other errors. */
export function roleCreateErrorText(t: TFunction, error: ClientError): string | null {
  if (error.code === "unknown_role") return t("roles.createError.unknown_role");
  if (error.code !== "role_unavailable") return null;
  return error.params?.reason === "small_model" ? t("roles.createError.small_model") : t("roles.createError.session_kind");
}

export function RoleErrorLine({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const error = useRoleChange((x) => x.errors.get(sessionId));
  if (!error) return null;
  return (
    <div className={cs.error} role="alert">
      {roleErrorText(t, error)}
    </div>
  );
}

/**
 * A role change in the transcript (ROLE-187): the compaction strip's divider with «Роль: <name>», as the model's
 * change has; a fall back to the base role on a small model says so, the agent's change (ROLE-198) its reason, a change
 * from the user's words (ROLE-204) «(по вашей просьбе)».
 */
export function RoleChangeStrip({ from, to, reason, agentReason }: { from: RoleId; to: RoleId; reason: RoleChangeReason; agentReason?: string }) {
  const { t } = useTranslation();
  const name = useRoleName();
  // The agent's own change (ROLE-198): «Роль: Ревьюер (агент: причина)».
  const text =
    reason === "small_model"
      ? t("roles.stripSmallModel", { role: name(to), from: name(from) })
      : reason === "agent" && agentReason
        ? t("roleSwitch.strip", { role: name(to), reason: agentReason })
        : reason === "words"
          ? t("roleWords.strip", { role: name(to) })
          : t("roles.strip", { role: name(to) });
  return (
    <div className={cps.strip}>
      <div className={cps.divider} role="separator" aria-label={text}>
        <span className={cps.label} title={text}>
          {text}
        </span>
      </div>
    </div>
  );
}

// «Профили моделей» wired (CONN-040): the model from the settings store (or the default main model, else
// the first one listed), the stored profile from the client's `profiles` (live), the defaults from
// `getProfile`; a change goes out with `setProfile` and works from the model's next turn.
import { useEffect, useMemo, useRef, useState } from "react";
import { CommandError, type ClientError, type ModelProfileDefaults, type ModelProfileInput } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState, useProviderConnections } from "@code-gremlin/client/react";
import { useDefaultsStore } from "../defaults/defaultsStore";
import { settingsActions, useSettingsStore } from "../settingsStore";
import { ProfilesView, type ProfileConnection } from "./ProfilesView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });
const key = (t: { connectionId: string; modelId: string }) => `${t.connectionId}\n${t.modelId}`;
/** Profile fields with a row of their own (`compat.<flag>` rows too). */
const ROW_FIELDS: readonly string[] = ["contextWindow", "maxTokens", "temperature", "repeatPenalty", "reasoning", "editMode", "format", "cacheRetention"];

export function ConnectedProfiles() {
  const client = useDaemonClient();
  const { list } = useProviderConnections();
  const scans = useDaemonState((s) => s.connectionModels);
  const stored = useDaemonState((s) => s.profiles.list);
  const asked = useSettingsStore((s) => s.profile);
  const mainDefault = useDefaultsStore((s) => s.model);

  const connections: ProfileConnection[] = useMemo(
    () =>
      list.map((c) => {
        // Every downloaded chat model, also one not served yet (LM Studio without just-in-time loading).
        const listed = (scans[c.id]?.models ?? []).filter((m) => m.type !== "embedding").map((m) => m.id);
        const withProfile = stored.filter((p) => p.connectionId === c.id && !listed.includes(p.modelId)).map((p) => p.modelId);
        return { id: c.id, name: c.displayName, kind: c.kind, models: [...listed, ...withProfile] };
      }),
    [list, scans, stored],
  );

  // The model asked for when its connection is there (a model it does not list: its first one); else
  // the default main model, else the first model listed.
  const shown = useMemo((): { connectionId: string; modelId: string | null } | null => {
    const c = asked && connections.find((x) => x.id === asked.connectionId);
    if (c) return { connectionId: c.id, modelId: asked.modelId && c.models.includes(asked.modelId) ? asked.modelId : (c.models[0] ?? null) };
    if (mainDefault && connections.find((x) => x.id === mainDefault.connectionId)?.models.includes(mainDefault.modelId)) return mainDefault;
    const first = connections.find((x) => x.models.length > 0);
    return first ? { connectionId: first.id, modelId: first.models[0]! } : connections[0] ? { connectionId: connections[0].id, modelId: null } : null;
  }, [asked, mainDefault, connections]);
  const model = shown?.modelId ? { connectionId: shown.connectionId, modelId: shown.modelId } : null;

  const [defaults, setDefaults] = useState<{ key: string; value: ModelProfileDefaults } | null>(null);
  const [loadError, setLoadError] = useState<{ key: string; error: ClientError } | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, ClientError>>({});
  const [formKey, setFormKey] = useState(0);
  const shownKey = model ? key(model) : null;
  // A reply about a model no longer shown (the user picked another one meanwhile) is dropped.
  const current = useRef(shownKey);
  current.current = shownKey;
  // The scan of the model's connection: a new one may change its defaults (the context of a loaded model).
  const scan = model ? scans[model.connectionId] : undefined;

  useEffect(() => {
    setError(null);
    setFieldErrors({});
  }, [shownKey]);
  useEffect(() => {
    if (!model) return;
    let live = true;
    const k = key(model);
    client.getProfile(model.connectionId, model.modelId).then(
      (v) => {
        if (!live) return;
        if (v.defaults) setDefaults({ key: k, value: v.defaults });
        setLoadError(null);
      },
      (e) => live && setLoadError({ key: k, error: asError(e) }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, shownKey, scan]);

  const profile = (model && stored.find((p) => p.connectionId === model.connectionId && p.modelId === model.modelId)?.profile) || {};

  const onChange = (changes: ModelProfileInput) => {
    if (!model) return;
    const fields = Object.keys(changes).flatMap((f) =>
      f === "compat" && changes.compat ? Object.keys(changes.compat).map((x) => `compat.${x}`) : [f],
    );
    // A typed word is no number: said under the field, nothing sent (JSON would turn NaN into null, a reset).
    const bad = (["contextWindow", "maxTokens", "temperature", "repeatPenalty"] as const).find((f) => typeof changes[f] === "number" && Number.isNaN(changes[f]));
    if (bad) {
      setFieldErrors((x) => ({ ...x, [bad]: { code: "profile_invalid", params: { field: bad } } }));
      return;
    }
    setError(null);
    setFieldErrors((x) => Object.fromEntries(Object.entries(x).filter(([f]) => !fields.includes(f))));
    const k = key(model);
    client.setProfile(model.connectionId, model.modelId, changes).then(
      (v) => current.current === k && v.defaults && setDefaults({ key: k, value: v.defaults }),
      (e) => {
        if (current.current !== k) return;
        const err = asError(e);
        const field = err.code === "profile_invalid" ? err.params?.field : undefined;
        // Under its row when the page has one (a field or a `compat.<flag>`); `compat` and the rest above.
        if (typeof field === "string" && (ROW_FIELDS.includes(field) || field.startsWith("compat."))) setFieldErrors((x) => ({ ...x, [field]: err }));
        else setError(err);
      },
    );
  };

  return (
    <ProfilesView
      connections={connections}
      target={shown}
      onTarget={(t) => settingsActions.setProfile(t)}
      profile={profile}
      defaults={shownKey && defaults?.key === shownKey ? defaults.value : null}
      loadError={shownKey && loadError?.key === shownKey ? loadError.error : null}
      error={error}
      fieldErrors={fieldErrors}
      onChange={onChange}
      formKey={formKey}
      onDismissError={(field) => setFieldErrors((x) => Object.fromEntries(Object.entries(x).filter(([f]) => f !== field)))}
      onResetAll={() => {
        if (!model) return;
        setError(null);
        setFieldErrors({});
        const k = key(model);
        client.resetProfile(model.connectionId, model.modelId).then(
          () => current.current === k && setFormKey((n) => n + 1),
          (e) => current.current === k && setError(asError(e)),
        );
      }}
    />
  );
}

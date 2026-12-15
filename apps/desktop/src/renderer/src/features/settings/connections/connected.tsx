// «Подключения» wired to the daemon client: connections, scans, discovery, model load and unload,
// run limits. Errors of an action stay under its connection until the next action there.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, supportsLan, type ClientError, type ConnectionInfo, type ConnectionInput, type ConnectionModels, type ConnectionTestResult, type DiscoveredServer } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useProviderConnections } from "@code-gremlin/client/react";
import { create } from "zustand";
import { Button, Dialog } from "@/ui";
import { useDefaultsStore } from "../defaults/defaultsStore";
import { chatModels, profileContext } from "@/features/composer/catalog";
import { settingsActions, useSettingsStore, type ConnectionDraft } from "../settingsStore";
import { ConnectionForm } from "./ConnectionForm";
import { ConnectionsView, modelKey, type ConnectionsBusy, type ConnectionsViewProps } from "./ConnectionsView";
import { errorText } from "./errors";
import s from "./Connections.module.css";

/** Which servers are expanded; kept while the window lives, so switching sections keeps it. */
const useExpanded = create<{ ids: ReadonlySet<string> | null }>(() => ({ ids: null }));

/** Model loads and unloads under way (a load may take minutes): kept outside the section, so leaving it keeps them. */
const useModelOps = create<{ ops: Readonly<Record<string, "loading" | "unloading">> }>(() => ({ ops: {} }));

/** This window asked for a search on the local network: it shows how that ended. An old result alone says nothing. */
const useLanAsked = create<{ asked: boolean }>(() => ({ asked: false }));

/** Test hook: forget which servers are open and the loads under way. */
export function resetConnectionsUi() {
  useLanAsked.setState({ asked: false });
  useExpanded.setState({ ids: null });
  useModelOps.setState({ ops: {} });
}

const toError = (err: unknown): ClientError => (err instanceof CommandError ? err.error : { code: "other" as ClientError["code"] });

export interface ConnectedConnectionsProps {
  defaults?: ConnectionsViewProps["defaults"];
}

type TestState = { running: boolean; result?: ConnectionTestResult; error?: ClientError } | null;

/** The open form: a new connection (with a found server's type and address, CONN-169), or the settings of one. */
type FormState = { kind: "add"; draft?: ConnectionDraft } | { kind: "edit"; id: string } | null;

export function ConnectedConnections({ defaults }: ConnectedConnectionsProps) {
  const { model: mainRef, chipModel: chipsRef } = useDefaultsStore();
  const roles = { main: mainRef ?? null, chips: chipsRef ?? null };
  const client = useDaemonClient();
  const { list, defaultConnectionId, loaded } = useProviderConnections();
  // A daemon from before M4 sends no connections (POLISH-066): nothing here can be added to it.
  const outdated = useConnection().status === "connected" && !loaded;
  // `kind` of a connection: protocol 2 (POLISH-066); an older daemon would drop it without a word.
  const knowsKind = (useDaemonState((st) => st.protocol?.daemon) ?? 0) >= 2;
  // Type `omlx`: protocol 43 (CONN-169).
  const knowsOmlx = (useDaemonState((st) => st.protocol?.daemon) ?? 0) >= 43;
  // The search on the local network, and a private address taken for a local server: protocol 61 (CONN-252).
  const knowsLan = useDaemonState((st) => supportsLan(st.protocol));
  const lan = useDaemonState((st) => st.lanScan);
  const lanAsked = useLanAsked((x) => x.asked);
  const profiles = useDaemonState((st) => st.profiles.list);
  const models = useDaemonState((s) => s.connectionModels);
  const discovery = useDaemonState((s) => s.discovery);
  const stored = useExpanded((s) => s.ids);
  // The default connection is open the first time, as on screen 5.
  const expanded = stored ?? new Set(defaultConnectionId ? [defaultConnectionId] : []);
  const [busy, setBusy] = useState<ConnectionsBusy>({});
  const [errors, setErrors] = useState<Record<string, ClientError>>({});

  const setError = useCallback((id: string, error: ClientError | null) => {
    setErrors((e) => {
      const next = { ...e };
      if (error) next[id] = error;
      else delete next[id];
      return next;
    });
  }, []);

  // Errors of connections that are gone go with them.
  useEffect(() => {
    setErrors((e) => {
      const ids = new Set(list.map((c) => c.id));
      const keep = Object.entries(e).filter(([id]) => ids.has(id));
      return keep.length === Object.keys(e).length ? e : Object.fromEntries(keep);
    });
  }, [list]);

  const run = useCallback(
    async (id: string, action: () => Promise<unknown>) => {
      setError(id, null);
      try {
        await action();
      } catch (err) {
        setError(id, toError(err));
      }
    },
    [setError],
  );

  const toggle = (id: string) => {
    const next = new Set(expanded);
    // Collapsing a server closes its settings: their unsaved changes are dropped with their check.
    if (next.has(id) && form?.kind === "edit" && form.id === id) openForm(null);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    useExpanded.setState({ ids: next });
  };

  const modelOps = useModelOps((x) => x.ops);
  const setModelOp = (key: string, op: "loading" | "unloading" | null) =>
    useModelOps.setState(({ ops }) => {
      const next = { ...ops };
      if (op) next[key] = op;
      else delete next[key];
      return { ops: next };
    });

  const setRefreshing = (id: string, on: boolean) =>
    setBusy((b) => {
      const refreshing = new Set(b.refreshing);
      if (on) refreshing.add(id);
      else refreshing.delete(id);
      return { ...b, refreshing };
    });

  /** Opens a server, on top of what is open now (read at the time of the call, not of the render). */
  const expand = (id: string) => {
    const now = useExpanded.getState().ids ?? new Set(defaultConnectionId ? [defaultConnectionId] : []);
    useExpanded.setState({ ids: new Set([...now, id]) });
  };

  const [findError, setFindError] = useState<ClientError | null>(null);
  const onFindServers = () => {
    setBusy((b) => ({ ...b, finding: true }));
    setFindError(null);
    client
      .findServers()
      .catch((err) => setFindError(toError(err)))
      .finally(() => setBusy((b) => ({ ...b, finding: false })));
  };

  // «Добавить» on a found server: one request per server at a time; a failure stays beside it.
  const [foundErrors, setFoundErrors] = useState<Record<string, ClientError>>({});
  const onAddFound = (server: DiscoveredServer) => {
    // A server that wants a key: the form with its type and address, the user types their key (CONN-169).
    if (server.authRequired) {
      openForm({ kind: "add", draft: { type: server.type, url: server.url } });
      return;
    }
    if (busy.adding?.has(server.url)) return;
    const setAdding = (on: boolean) =>
      setBusy((b) => {
        const adding = new Set(b.adding);
        if (on) adding.add(server.url);
        else adding.delete(server.url);
        return { ...b, adding };
      });
    setAdding(true);
    setFoundErrors(({ [server.url]: _, ...rest }) => rest);
    client
      .addConnection({ type: server.type, url: server.url })
      .then(
        (c: ConnectionInfo) => {
          expand(c.id);
          client.scanModels(c.id).catch(() => {});
        },
        (err) => setFoundErrors((e) => ({ ...e, [server.url]: toError(err) })),
      )
      .finally(() => setAdding(false));
  };

  // ---- forms ----
  const [form, setForm] = useState<FormState>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<ClientError | null>(null);
  const [test, setTest] = useState<TestState>(null);
  const [removing, setRemoving] = useState<ConnectionInfo | null>(null);
  const [removeError, setRemoveError] = useState<ClientError | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  // Answers of a test or save apply only to the form that sent them (another may be open by then).
  const formToken = useRef(0);
  const openForm = (next: FormState) => {
    formToken.current += 1;
    setFormBusy(false);
    setForm(next);
    setFormError(null);
    setTest(null);
  };
  // The model menu asked for a new connection to a found server (CONN-169): its form opens here, once.
  const draft = useSettingsStore((st) => st.draft);
  useEffect(() => {
    if (!draft) return;
    settingsActions.clearDraft();
    if (!outdated) openForm({ kind: "add", draft });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, outdated]);

  // A connection removed elsewhere closes its form.
  useEffect(() => {
    if (form?.kind === "edit" && !list.some((c) => c.id === form.id)) setForm(null);
  }, [form, list]);

  // A check answers for the values it was sent with: an edit meanwhile drops its answer.
  const testToken = useRef(0);
  const onDraftEdit = () => {
    testToken.current += 1;
    setTest(null);
  };
  const runTest = (input: ConnectionInput, id?: string) => {
    const token = formToken.current;
    const sent = ++testToken.current;
    const mine = () => token === formToken.current && sent === testToken.current;
    setTest((x) => ({ running: true, result: x?.result }));
    client.testConnection(id ? { id, connection: input } : { connection: input }).then(
      (result) => mine() && setTest({ running: false, result }),
      (err) => mine() && setTest({ running: false, error: toError(err) }),
    );
  };

  const submit = (input: ConnectionInput, id?: string) => {
    const token = formToken.current;
    const mine = () => token === formToken.current;
    setFormBusy(true);
    setFormError(null);
    const done = id ? client.updateConnection(id, input) : client.addConnection(input);
    done.then(
      (c) => {
        if (!id) expand(c.id);
        if (c.kind === "local") client.scanModels(c.id).catch(() => {});
        if (!mine()) return;
        openForm(null);
      },
      (err) => {
        if (!mine()) return;
        setFormBusy(false);
        setFormError(toError(err));
      },
    );
  };

  // The answer of a removal applies only to the dialog that asked (another may be open by then).
  const removingRef = useRef<ConnectionInfo | null>(null);
  removingRef.current = removing;
  const remove = () => {
    const target = removing;
    if (!target || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    client.removeConnection(target.id).then(
      () => {
        // Its form goes too, also when the daemon brings back an implicit connection under the same id.
        if (form?.kind === "edit" && form.id === target.id) openForm(null);
        if (removingRef.current !== target) return;
        setRemoveBusy(false);
        setRemoving(null);
      },
      (err) => {
        if (removingRef.current !== target) return;
        setRemoveBusy(false);
        setRemoveError(toError(err));
      },
    );
  };

  const addForm =
    form?.kind === "add" && !outdated ? (
      <section className={s.server} data-stroke="line" data-edge="top">
        <ConnectionForm
          key={form.draft ? `draft:${form.draft.type}:${form.draft.url}` : "add"}
          initial={form.draft}
          knowsOmlx={knowsOmlx}
          knowsLan={knowsLan}
          busy={formBusy}
          error={formError}
          test={test}
          onTest={(input) => runTest(input)}
          onEdit={onDraftEdit}
          knowsKind={knowsKind}
          onSubmit={(input) => submit(input)}
          onCancel={() => openForm(null)}
        />
      </section>
    ) : undefined;

  const editForm = (id: string) => {
    if (form?.kind !== "edit" || form.id !== id) return null;
    const c = list.find((x) => x.id === id);
    if (!c) return null;
    return (
      <div className={s.editForm}>
        <ConnectionForm
          key={id}
          connection={c}
          knowsOmlx={knowsOmlx}
          knowsLan={knowsLan}
          busy={formBusy}
          error={formError}
          test={test}
          onTest={(input) => runTest(input, id)}
          onEdit={onDraftEdit}
          knowsKind={knowsKind}
          onSubmit={(input) => submit(input, id)}
          onCancel={() => openForm(null)}
          onRemove={() => {
            setRemoveError(null);
            setRemoveBusy(false);
            setRemoving(c);
          }}
        />
      </div>
    );
  };

  return (
    <>
    <ConnectionsView
      connections={list}
      models={models}
      found={discovery.servers}
      hints={discovery.hints}
      lan={lan}
      lanStatus={lanAsked || lan?.state === "running"}
      onFindLan={knowsLan ? () => useLanAsked.setState({ asked: client.scanLan() }) : undefined}
      onCancelLan={() => client.cancelLanScan()}
      expanded={expanded}
      busy={{ ...busy, models: modelOps }}
      errors={errors}
      roles={roles}
      onToggle={toggle}
      onFindServers={onFindServers}
      onAddFound={onAddFound}
      findError={findError}
      foundErrors={foundErrors}
      onRefresh={(id) => {
        setRefreshing(id, true);
        void run(id, () => client.scanModels(id)).finally(() => setRefreshing(id, false));
      }}
      onProfile={(id) => settingsActions.openProfile({ connectionId: id, modelId: profileModel(id, models[id], roles) })}
      onLimit={(id, limit) => void run(id, () => client.updateConnection(id, { maxConcurrent: limit }))}
      onLoad={(id, modelId) => {
        const key = modelKey(id, modelId);
        setModelOp(key, "loading");
        // The profile's context, when it sets one: the size sessions on the model count with (POLISH-066).
        void run(id, () => client.loadModel(id, modelId, profileContext(profiles, id, modelId))).finally(() => setModelOp(key, null));
      }}
      onUnload={(id, modelId) => {
        const key = modelKey(id, modelId);
        setModelOp(key, "unloading");
        void run(id, () => client.unloadModel(id, { modelId })).finally(() => setModelOp(key, null));
      }}
      onAddManual={() => openForm({ kind: "add" })}
      onEdit={(id) => openForm(form?.kind === "edit" && form.id === id ? null : { kind: "edit", id })}
      addForm={addForm}
      editForm={editForm}
      defaults={defaults}
      outdated={outdated}
      profiles={profiles}
    />
    {removing && <RemoveDialog connection={removing} busy={removeBusy} error={removeError} onConfirm={remove} onClose={() => setRemoving(null)} />}
    </>
  );
}

function RemoveDialog({ connection, busy, error, onConfirm, onClose }: { connection: ConnectionInfo; busy: boolean; error: ClientError | null; onConfirm(): void; onClose(): void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      title={t("settingsConnections.removeDialog.title", { name: connection.displayName })}
      description={t("settingsConnections.removeDialog.description")}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{t("settingsConnections.removeDialog.cancel")}</Button>
          {/* Not `disabled` while busy: the focus stays in the dialog, so esc still closes it. */}
          <Button variant="danger" aria-disabled={busy || undefined} onClick={() => !busy && onConfirm()}>
            {t("settingsConnections.removeDialog.confirm")}
          </Button>
        </>
      }
    >
      {error && (
        <p className={s.error} role="alert">
          {errorText(t, error)}
        </p>
      )}
    </Dialog>
  );
}

/**
 * The model «Профиль модели» of a connection opens (CONN-040): its main default model, else its chips'
 * default, else its loaded model, else the first one it lists; none when it lists none.
 */
export function profileModel(
  connectionId: string,
  scan: ConnectionModels | undefined,
  roles: { main?: { connectionId: string; modelId: string } | null; chips?: { connectionId: string; modelId: string } | null },
): string | undefined {
  const list = chatModels(scan?.models ?? []);
  const has = (r?: { connectionId: string; modelId: string } | null) => (r && r.connectionId === connectionId && list.some((m) => m.id === r.modelId) ? r.modelId : undefined);
  return has(roles.main) ?? has(roles.chips) ?? list.find((m) => m.loaded)?.id ?? list[0]?.id;
}

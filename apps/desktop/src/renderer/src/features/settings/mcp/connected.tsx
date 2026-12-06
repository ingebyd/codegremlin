// «MCP» wired to the daemon client (MCP-051). The list is asked for the open session's folder, so the
// global servers show their state there and the project's `.mcp.json` servers come with them; `mcpStatus`
// events newer than the list show at once. Sign-in opens the daemon's URL with `window.open` (http and https
// only, MCP-055), which the main process hands to the system browser (shell.openExternal, src/main/window.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, mcpStatusKey, supportsMcpJson, supportsMcpProjects, type ClientError, type McpServerInfo, type McpServerInput, type McpServerList, type McpStatusEntry } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useSession, useSessions } from "@code-gremlin/client/react";
import { create } from "zustand";
import { useOpenSessionId } from "@/app/openSession";
import { homeDir, tildePath } from "@/features/composer/models";
import { projectPath } from "./Access";
import { Button, Dialog } from "@/ui";
import { mcpErrorText } from "./errors";
import { McpJsonDialog } from "./McpJsonDialog";
import { McpServerForm } from "./McpServerForm";
import { McpView, serverKey, type LoginView, type ServerBusy, type ToolsEntry } from "./McpView";
import c from "../connections/Connections.module.css";
import s from "./Mcp.module.css";

/** Which servers are expanded; kept while the window lives, so switching sections keeps it. */
const useExpanded = create<{ keys: ReadonlySet<string> }>(() => ({ keys: new Set() }));

/** Test hook: forget which servers are open. */
export function resetMcpUi() {
  useExpanded.setState({ keys: new Set() });
}

const toError = (err: unknown): ClientError => (err instanceof CommandError ? err.error : { code: "internal", detail: String(err) });

/** The list of a folder with the statuses known when it came: later ones show over it. */
interface Listing {
  cwd: string | null;
  /** The parent's folder a chip's list was asked with (MCP-055). */
  configCwd: string | undefined;
  list: McpServerList;
  seen: Readonly<Record<string, McpStatusEntry>>;
}

type FormState = { kind: "add" } | { kind: "edit"; name: string } | null;

/** A sign-in started here: its id (the end comes in `state.mcp.logins`) and the URL to open again. */
interface LoginStart {
  loginId: string;
  url: string;
}

const folderName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

/** Whether a sign-in URL from the daemon is a web page (MCP-055): only http and https are opened. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * The projects «Доступ» offers (MCP-181): the folders sessions were made in (not chats, not sessions without a
 * folder), each once.
 */
export function projectChoices(sessions: readonly { repoRoot: string; chat?: boolean; scratch?: boolean }[]): string[] {
  return [...new Set(sessions.filter((x) => !x.chat && !x.scratch && x.repoRoot).map((x) => projectPath(x.repoRoot)))];
}

/** «Выбрать папку…»: the system's folder dialog; null when cancelled or not there. */
export async function pickProjectFolder(): Promise<string | null> {
  return (await window.agent?.pickFolder(undefined)) ?? null;
}

/** Opens a sign-in page in the system browser (the main process hands `window.open` to it); false when refused. */
function openLogin(url: string): boolean {
  if (!isWebUrl(url)) return false;
  window.open(url, "_blank");
  return true;
}

export function ConnectedMcp() {
  const client = useDaemonClient();
  const mcp = useDaemonState((x) => x.mcp);
  const session = useSession(useOpenSessionId());
  // A chip (MCP-055): its servers run in its own folder (its worktree) with the entries of its parent's
  // `.mcp.json`, as the daemon gives them to its session; so the list is asked for both folders.
  const sessions = useSessions();
  const parent = session?.parentId ? sessions.find((x) => x.id === session.parentId) : undefined;
  // A chat has no folder (POLISH-113, `cwd` empty): the global servers, as without a session.
  const cwd = session?.cwd || null;
  const configCwd = cwd !== null && parent && parent.cwd !== cwd ? parent.cwd : undefined;
  const home = homeDir();
  const choices = useMemo(() => projectChoices(sessions), [sessions]);
  const access = useDaemonState((x) => supportsMcpProjects(x.protocol));
  const jsonSupported = useDaemonState((x) => supportsMcpJson(x.protocol));

  // ---- the list ----
  const [listing, setListing] = useState<Listing | null>(null);
  const [listError, setListError] = useState<ClientError | null>(null);
  const listToken = useRef(0);
  /** The global list as the client had it when a list came: a later change is someone else's (a broadcast). */
  const seenServers = useRef<unknown>(null);
  const take = useCallback(
    (forCwd: string | null, forConfig: string | undefined, list: McpServerList) => {
      const now = client.getState().mcp;
      seenServers.current = now.servers;
      setListing({ cwd: forCwd, configCwd: forConfig, list, seen: now.status });
    },
    [client],
  );
  const refresh = useCallback(() => {
    const token = ++listToken.current;
    client.listMcpServers(cwd ?? undefined, configCwd).then(
      (list) => {
        if (token !== listToken.current) return;
        setListError(null);
        take(cwd, configCwd, list);
      },
      (err) => token === listToken.current && setListError(toError(err)),
    );
  }, [client, cwd, configCwd, take]);
  // Again for another folder, when a sign-in ends (signedIn, a restart after it), and after a reconnect
  // (a read that failed during an outage, a daemon that restarted).
  const connected = useConnection().status === "connected";
  const loginsDone = Object.values(mcp.logins).filter((l) => l.status !== "pending").length;
  useEffect(() => {
    if (connected) refresh();
  }, [refresh, loginsDone, connected]);
  // Again when the global list changed elsewhere (not by the answer to this section's own request).
  useEffect(() => {
    if (seenServers.current !== null && mcp.servers !== seenServers.current) refresh();
  }, [mcp.servers, refresh]);
  // A project entry the list does not describe any more (`.mcp.json` changed: a new server, or one
  // listed as approved that now needs approval): ask again.
  const listed = listing?.cwd === cwd && listing.configCwd === configCwd ? listing : null;
  // An approval is the project's, but its event names the folder it was given in (MCP-055: a chip, its parent, a
  // sibling chip): an event of another folder that disagrees with a listed server's approval only asks again,
  // its state is not shown here. A new server shows from this folder's own events.
  const staleProject = Object.values(mcp.status).some((e) => {
    if (e.scope !== "project" || !listed?.list.root || e === listed.seen[mcpStatusKey(e.name, e.scope, e.root)]) return false;
    const x = listed.list.servers.find((y) => y.scope === "project" && y.name === e.name);
    if (!x) return e.root === listed.list.root;
    return (x.approved === true) !== (e.state.status !== "needs_approval");
  });
  useEffect(() => {
    if (staleProject) refresh();
  }, [staleProject, refresh]);

  /**
   * The root of a server's instance for this folder: none for a global HTTP one, and none for a global one limited to
   * other projects (MCP-181: the daemon runs it without a folder for the settings).
   */
  const rootOf = useCallback(
    (x: McpServerInfo): string | null => {
      if (x.scope === "global" && (x.transport !== "stdio" || (x.projects && !(listed?.list.project && x.projects.includes(listed.list.project))))) return null;
      return listed?.list.root ?? null;
    },
    [listed],
  );
  /** A server with the newest state: an `mcpStatus` that came after the list wins. */
  const live = useCallback(
    (x: McpServerInfo): McpServerInfo => {
      const root = rootOf(x);
      const key = mcpStatusKey(x.name, x.scope, root);
      const now = mcp.status[key];
      return now && now !== listed?.seen[key] ? { ...x, state: now.state } : x;
    },
    [mcp.status, listed, rootOf],
  );
  // A connector's server shows in «Коннекторы» (LINK-105), not here: only one a card of the catalog manages (its
  // name is the connector's id). A marked entry no card shows (renamed by hand) stays here, so it can be removed.
  const connectorIds = useDaemonState((x) => x.connectors.list);
  const globals = useMemo(() => {
    const managed = (x: McpServerInfo) => x.connector !== undefined && x.connector === x.name && connectorIds.some((y) => y.id === x.name);
    return (listed ? listed.list.servers.filter((x) => x.scope === "global") : mcp.servers).filter((x) => !managed(x)).map(live);
  }, [listed, mcp.servers, live, connectorIds]);
  const projectServers = useMemo(() => listed?.list.servers.filter((x) => x.scope === "project").map(live), [listed, live]);
  /**
   * The folder of commands about a server: the session's (a project server needs it, a global stdio one
   * runs there). A global server a project server of the same name hides there is asked without it: with
   * the folder the daemon would take the project's entry.
   */
  const folderFor = useCallback(
    (x: McpServerInfo) => (x.scope === "global" && projectServers?.some((y) => y.name === x.name) ? undefined : (cwd ?? undefined)),
    [cwd, projectServers],
  );

  // ---- per server: errors, busy, tools ----
  const [errors, setErrors] = useState<Record<string, ClientError>>({});
  const [busy, setBusy] = useState<Record<string, ServerBusy>>({});
  const setError = (key: string, e: ClientError | null) =>
    setErrors((x) => {
      const next = { ...x };
      if (e) next[key] = e;
      else delete next[key];
      return next;
    });
  const setBusyOf = (key: string, b: ServerBusy | null) =>
    setBusy((x) => {
      const next = { ...x };
      if (b) next[key] = b;
      else delete next[key];
      return next;
    });
  const run = async (x: McpServerInfo, b: ServerBusy, action: () => Promise<unknown>): Promise<boolean> => {
    const key = serverKey(x);
    setError(key, null);
    setBusyOf(key, b);
    try {
      await action();
      return true;
    } catch (err) {
      const e = toError(err);
      setError(key, e);
      // The entry changed or went (`.mcp.json` edited, another client): the list shows what is there now.
      if (["mcp_needs_approval", "mcp_config_changed", "unknown_mcp_server"].includes(e.code)) refresh();
      return false;
    } finally {
      setBusyOf(key, null);
    }
  };

  const expanded = useExpanded((x) => x.keys);
  // Tools are asked again after any status of the server newer than the asking (a restart, a list change):
  // the signature is the last `mcpStatus` entry itself, a new object each time.
  const [tools, setTools] = useState<Record<string, ToolsEntry & { sig?: unknown; conf?: string }>>({});
  /** What a server runs or asks: a changed entry has other tools. */
  const confOf = (x: McpServerInfo) => JSON.stringify([x.transport, x.command, x.args, x.url, x.configHash, x.env, x.headers, x.secretEnv, x.secretHeaders, x.projects]);
  const all = useMemo(() => [...globals, ...(projectServers ?? [])], [globals, projectServers]);
  const statusOf = useCallback(
    (x: McpServerInfo) => mcp.status[mcpStatusKey(x.name, x.scope, rootOf(x))] ?? null,
    [mcp.status, rootOf],
  );
  const sigOf = statusOf;
  const sigs = useRef<Record<string, unknown>>({});
  sigs.current = Object.fromEntries(all.map((x) => [serverKey(x), sigOf(x)]));
  const loadTools = useCallback(
    (x: McpServerInfo) => {
      const key = serverKey(x);
      // The old tools stay while the same entry is asked again; a changed entry shows none until its own come.
      setTools((t) => ({ ...t, [key]: t[key]?.conf === confOf(x) ? { ...t[key], loading: true } : { loading: true } }));
      const at = folderFor(x);
      client.mcpTools(x.name, at, at === undefined ? undefined : configCwd).then(
        (r) => setTools((t) => ({ ...t, [key]: { tools: r.tools, sig: sigs.current[key], conf: confOf(x) } })),
        (err) => setTools((t) => ({ ...t, [key]: { error: toError(err), sig: sigs.current[key], conf: confOf(x) } })),
      );
    },
    [client, folderFor, configCwd],
  );
  // An expanded server: its tools, again when it is ready after a status newer than the last asking.
  useEffect(() => {
    for (const x of all) {
      const key = serverKey(x);
      if (!expanded.has(key) || (x.scope === "project" && x.approved !== true)) continue;
      const entry = tools[key];
      if (entry?.loading || x.state.status === "needs_auth" || x.state.status === "error") continue;
      if (!entry || entry.conf !== confOf(x) || (x.state.status === "ready" && entry.sig !== sigOf(x))) loadTools(x);
    }
  }, [all, expanded, tools, loadTools, sigOf]);
  // Another folder: other instances, other tools.
  useEffect(() => setTools({}), [cwd, configCwd]);

  const toggle = (x: McpServerInfo) => {
    const key = serverKey(x);
    const next = new Set(expanded);
    if (next.has(key)) {
      next.delete(key);
      if (form?.kind === "edit" && form.name === x.name && x.scope === "global") openForm(null);
    } else next.add(key);
    useExpanded.setState({ keys: next });
  };

  // ---- sign-in ----
  const [starts, setStarts] = useState<Record<string, LoginStart>>({});
  // A reconnect forgets the logins (the client's state starts again): an attempt here is no longer waited for.
  useEffect(() => {
    if (!connected) setStarts({});
  }, [connected]);
  const logins: Record<string, LoginView> = {};
  for (const [key, start] of Object.entries(starts)) {
    const entry = mcp.logins[start.loginId];
    logins[key] = entry ? { status: entry.status, ...(entry.error ? { error: entry.error } : {}) } : { status: "pending" };
  }
  const login = (x: McpServerInfo) =>
    void run(x, "login", async () => {
      const key = serverKey(x);
      setStarts(({ [key]: _, ...rest }) => rest);
      const r = x.scope === "project" && cwd ? await client.loginMcpServer(x.name, cwd, configCwd) : await client.loginMcpServer(x.name);
      if (!isWebUrl(r.url)) throw new CommandError("mcp.login", { code: "mcp_login_url_invalid" });
      setStarts((st) => ({ ...st, [key]: { loginId: r.loginId, url: r.url } }));
      openLogin(r.url);
    });
  const logout = (x: McpServerInfo) =>
    void run(x, "logout", async () => {
      const key = serverKey(x);
      setStarts(({ [key]: _, ...rest }) => rest);
      if (x.scope === "project" && cwd) await client.logoutMcpServer(x.name, cwd, configCwd);
      else await client.logoutMcpServer(x.name);
      refresh();
    });

  // ---- forms ----
  const [form, setForm] = useState<FormState>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<ClientError | null>(null);
  const formToken = useRef(0);
  const openForm = (next: FormState) => {
    formToken.current += 1;
    setForm(next);
    setFormBusy(false);
    setFormError(null);
  };
  // A server removed elsewhere closes its form.
  useEffect(() => {
    if (form?.kind === "edit" && !globals.some((x) => x.name === form.name)) setForm(null);
  }, [form, globals]);
  const submit = (name: string, input: McpServerInput) => {
    const token = formToken.current;
    const adding = form?.kind === "add";
    setFormBusy(true);
    setFormError(null);
    (adding ? client.addMcpServer(name, input) : client.updateMcpServer(name, input)).then(
      () => {
        if (token !== formToken.current) return;
        openForm(null);
        refresh();
      },
      (err) => {
        if (token !== formToken.current) return;
        setFormBusy(false);
        setFormError(toError(err));
      },
    );
  };

  // ---- removal, approval ----
  const [removing, setRemoving] = useState<McpServerInfo | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<ClientError | null>(null);
  const remove = () => {
    const target = removing;
    if (!target || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    client.removeMcpServer(target.name).then(
      () => {
        setRemoveBusy(false);
        setRemoving(null);
        if (form?.kind === "edit" && form.name === target.name) openForm(null);
        refresh();
      },
      (err) => {
        setRemoveBusy(false);
        setRemoveError(toError(err));
      },
    );
  };

  /** The project server being approved and the entry (hash) the dialog showed. */
  const [approving, setApproving] = useState<{ name: string; hash: string | undefined } | null>(null);
  const [approveBusy, setApproveBusy] = useState(false);
  const [approveError, setApproveError] = useState<ClientError | null>(null);
  // The dialog shows the entry as the list has it now (a changed `.mcp.json` shows its new entry).
  const approveTarget = approving ? projectServers?.find((x) => x.name === approving.name) : undefined;
  useEffect(() => {
    if (approving && listed && !approveTarget) setApproving(null);
    // The entry changed while the dialog was open: it shows the new one, says so, and only that one is approved.
    else if (approving && approveTarget && approveTarget.configHash !== approving.hash) {
      setApproving({ name: approving.name, hash: approveTarget.configHash });
      setApproveError({ code: "mcp_config_changed", params: { name: approving.name } });
    }
  }, [approving, approveTarget, listed]);
  const approve = () => {
    const target = approveTarget;
    const hash = approving?.hash;
    if (!target || !cwd || approveBusy || !hash || hash !== target.configHash) return;
    setApproveBusy(true);
    setApproveError(null);
    client.approveMcpServer(cwd, target.name, hash, configCwd).then(
      (list) => {
        setApproveBusy(false);
        setApproving(null);
        take(cwd, configCwd, list);
      },
      (err) => {
        setApproveBusy(false);
        setApproveError(toError(err));
        refresh();
      },
    );
  };
  const revoke = (x: McpServerInfo) => {
    if (!cwd) return;
    void run(x, "revoke", async () => {
      const list = await client.revokeMcpServer(cwd, x.name, configCwd);
      useExpanded.setState(({ keys }) => {
        const next = new Set(keys);
        next.delete(serverKey(x));
        return { keys: next };
      });
      take(cwd, configCwd, list);
    });
  };

  // ---- «Редактировать JSON» (MCP-182) ----
  /** The open editor: the text, the version it was made from, connectors left out, a removal waiting for «Удалить и сохранить». */
  const [json, setJson] = useState<{ text: string | null; version: string; connectors: string[]; removing: string[] | null } | null>(null);
  const [jsonBusy, setJsonBusy] = useState(false);
  const [jsonError, setJsonError] = useState<ClientError | null>(null);
  const jsonToken = useRef(0);
  const openJson = () => {
    const token = ++jsonToken.current;
    setJson({ text: null, version: "", connectors: [], removing: null });
    setJsonBusy(false);
    setJsonError(null);
    client.mcpJson().then(
      (r) => token === jsonToken.current && setJson({ text: r.text, version: r.version, connectors: r.connectors, removing: null }),
      (err) => token === jsonToken.current && setJsonError(toError(err)),
    );
  };
  const closeJson = () => {
    jsonToken.current += 1;
    setJson(null);
  };
  /** A save: checked first (dryRun); servers it would remove wait for the confirmation. */
  const saveJson = (confirmed: boolean) => {
    if (!json || json.text === null || jsonBusy) return;
    const { text, version } = json;
    const token = jsonToken.current;
    setJsonBusy(true);
    setJsonError(null);
    const fail = (err: unknown) => {
      if (token !== jsonToken.current) return;
      setJsonBusy(false);
      setJson((j) => j && { ...j, removing: null });
      setJsonError(toError(err));
    };
    const save = () =>
      client.saveMcpJson(text, version).then((done) => {
        if (token !== jsonToken.current) return;
        setJsonBusy(false);
        closeJson();
        // Only an edit form of a server that changed or went closes; another draft stays (codex round 2).
        if (form?.kind === "edit" && (done.changed.includes(form.name) || done.removed.includes(form.name))) openForm(null);
        refresh();
      }, fail);
    if (confirmed) return void save();
    client.saveMcpJson(text, version, true).then((plan) => {
      if (token !== jsonToken.current) return;
      if (plan.removed.length === 0) return void save();
      setJsonBusy(false);
      setJson((j) => j && { ...j, removing: plan.removed });
    }, fail);
  };

  // ---- how tools reach the model ----
  const settings = mcp.settings;
  const [settingsError, setSettingsError] = useState<ClientError | null>(null);
  useEffect(() => {
    if (!settings && connected)
      client.mcpSettings().then(
        () => setSettingsError(null),
        (err) => setSettingsError(toError(err)),
      );
  }, [client, settings, connected]);
  const changeSettings = (changes: Parameters<typeof client.mcpSettings>[0]) => {
    setSettingsError(null);
    client.mcpSettings(changes).catch((err) => setSettingsError(toError(err)));
  };

  // A session without a folder has no project servers (POLISH-078): only the global ones.
  const project = cwd && !session?.scratch
    ? {
        name: folderName(session?.repoRoot ?? cwd),
        path: tildePath(listed?.list.project ?? session?.repoRoot ?? cwd, home),
        ...(projectServers ? { servers: projectServers } : {}),
        error: listError ?? listed?.list.projectError ?? null,
      }
    : null;

  return (
    <>
      <McpView
        servers={globals}
        loaded={mcp.loaded || !!listed}
        project={project}
        expanded={expanded}
        tools={tools}
        errors={errors}
        busy={busy}
        logins={logins}
        settings={settings}
        settingsError={settingsError}
        access={access}
        onToggle={toggle}
        onRestart={(x) =>
          void run(x, "restart", async () => {
            const at = folderFor(x);
            await client.restartMcpServer(x.name, at, at === undefined ? undefined : configCwd);
            refresh();
          })
        }
        onEdit={(x) => openForm(form?.kind === "edit" && form.name === x.name ? null : { kind: "edit", name: x.name })}
        onLogin={login}
        onLogout={logout}
        onOpenLogin={(x) => {
          const start = starts[serverKey(x)];
          if (start) openLogin(start.url);
        }}
        onApprove={(x) => {
          setApproveError(null);
          setApproveBusy(false);
          setApproving({ name: x.name, hash: x.configHash });
        }}
        onRevoke={revoke}
        onAdd={() => openForm(form?.kind === "add" ? null : { kind: "add" })}
        {...(jsonSupported ? { onEditJson: openJson } : {})}
        onMode={(mode) => changeSettings({ mode })}
        onThreshold={(threshold) => {
          if (threshold === null) setSettingsError({ code: "mcp_settings_invalid", params: { field: "threshold" } });
          // The stored value back (typed again, or esc): nothing to send, nothing wrong.
          else if (threshold === settings?.threshold) setSettingsError(null);
          else changeSettings({ threshold });
        }}
        addForm={
          form?.kind === "add" ? (
            <McpServerForm busy={formBusy} error={formError} onSubmit={submit} onCancel={() => openForm(null)} projectChoices={choices} onPickFolder={pickProjectFolder} access={access} />
          ) : undefined
        }
        editForm={(name) => {
          if (form?.kind !== "edit" || form.name !== name) return null;
          const sv = globals.find((x) => x.name === name);
          if (!sv) return null;
          return (
            <div className={c.editForm}>
              <McpServerForm
                key={name}
                server={sv}
                busy={formBusy}
                error={formError}
                onSubmit={submit}
                onCancel={() => openForm(null)}
                projectChoices={choices}
                onPickFolder={pickProjectFolder}
                access={access}
                onRemove={() => {
                  setRemoveError(null);
                  setRemoveBusy(false);
                  setRemoving(sv);
                }}
              />
            </div>
          );
        }}
      />
      {json && (
        <McpJsonDialog
          text={json.text}
          connectors={json.connectors}
          busy={jsonBusy}
          error={jsonError}
          removing={json.removing}
          onChange={(text) => {
            setJson((j) => j && { ...j, text });
            // An error of the old text no longer says where the problem is; a stale one still holds.
            setJsonError((e) => (e?.code === "mcp_json_stale" ? e : null));
          }}
          onSave={() => saveJson(false)}
          onConfirm={() => saveJson(true)}
          onBack={() => setJson((j) => j && { ...j, removing: null })}
          // A save in flight is not cancelled by closing: the dialog stays until it answers (codex round 2).
          onClose={() => !jsonBusy && closeJson()}
        />
      )}
      {removing && <RemoveDialog server={removing} busy={removeBusy} error={removeError} onConfirm={remove} onClose={() => setRemoving(null)} />}
      {approveTarget && <ApproveDialog server={approveTarget} busy={approveBusy} error={approveError} onConfirm={approve} onClose={() => setApproving(null)} />}
    </>
  );
}

function RemoveDialog({ server, busy, error, onConfirm, onClose }: { server: McpServerInfo; busy: boolean; error: ClientError | null; onConfirm(): void; onClose(): void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      title={t("settingsMcp.removeDialog.title", { name: server.name })}
      description={t("settingsMcp.removeDialog.description")}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{t("settingsMcp.removeDialog.cancel")}</Button>
          {/* Not `disabled` while busy: the focus stays in the dialog, so esc still closes it. */}
          <Button variant="danger" aria-disabled={busy || undefined} onClick={() => !busy && onConfirm()}>
            {t("settingsMcp.removeDialog.confirm")}
          </Button>
        </>
      }
    >
      {error && (
        <p className={s.error} role="alert">
          {mcpErrorText(t, error)}
        </p>
      )}
    </Dialog>
  );
}

/** Approval of a `.mcp.json` server: what will run or be asked, and what goes to it (variables, the daemon's environment). */
export function ApproveDialog({ server: x, busy, error, onConfirm, onClose }: { server: McpServerInfo; busy?: boolean; error?: ClientError | null; onConfirm(): void; onClose(): void }) {
  const { t } = useTranslation();
  const stdio = x.transport === "stdio";
  const env = Object.entries(x.env ?? {});
  const none = t("settingsMcp.approveDialog.none");
  return (
    <Dialog
      title={t("settingsMcp.approveDialog.title", { name: x.name })}
      description={t(stdio ? "settingsMcp.approveDialog.stdio" : "settingsMcp.approveDialog.http")}
      onClose={onClose}
      width={560}
      top={160}
      actions={
        <>
          <Button onClick={onClose}>{t("settingsMcp.approveDialog.cancel")}</Button>
          <Button variant="primary" aria-disabled={busy || undefined} onClick={() => !busy && onConfirm()}>
            {t("settingsMcp.approveDialog.confirm")}
          </Button>
        </>
      }
    >
      <dl className={s.facts}>
        <Fact label={t(stdio ? "settingsMcp.approveDialog.command" : "settingsMcp.approveDialog.url")} value={(stdio ? argvText(x) : x.url) || none} />
        {stdio ? (
          <Fact label={t("settingsMcp.approveDialog.env")} value={env.length ? env.map(([k, v]) => `${k}=${v}`).join("\n") : none} />
        ) : (
          <Fact
            label={t("settingsMcp.approveDialog.headers")}
            value={x.headerKeys?.length ? x.headerKeys.join(", ") : none}
            hint={x.headerKeys?.length ? t("settingsMcp.approveDialog.headersHint") : undefined}
          />
        )}
        <Fact
          label={t("settingsMcp.approveDialog.variables")}
          value={x.variables?.length ? x.variables.join(", ") : none}
          hint={x.variables?.length ? t("settingsMcp.approveDialog.variablesHint") : undefined}
        />
      </dl>
      {error && (
        <p className={s.error} role="alert">
          {mcpErrorText(t, error)}
        </p>
      )}
    </Dialog>
  );
}

function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className={s.fact}>
      <dt className={s.factLabel}>{label}</dt>
      <dd className={s.factValue}>{value}</dd>
      {hint && <dd className={s.factHint}>{hint}</dd>}
    </div>
  );
}

/** A word of a command as it goes to the process: plain when unambiguous, else quoted (spaces, empty). */
const quote = (w: string) => (/^[\w@%+=:,./~-]+$/.test(w) ? w : JSON.stringify(w));

/** The command and each argument with exact boundaries (`["a b"]` and `["a", "b"]` look different). */
export function argvText(x: McpServerInfo): string {
  return [x.command ?? "", ...(x.args ?? [])].map(quote).join(" ");
}

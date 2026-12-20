// A new session (DESIGN-SPEC 10, 11.1): the chat card before the session exists. Without a project
// folder it is the first-launch layout (screen 20: empty chat; under the composer the row with mode
// and «Выбрать папку» left, model right, GUI-031); with one it is the new-session form (screen 4). «Начать» creates the session with the
// folder, the model and the text; the caller opens it. A project session needs a folder: the sessions without
// one (POLISH-078) are the «Чат» mode's now (POLISH-113), whose new chat screen has only the model, the mode and
// the text, and makes a chat session (a daemon before protocol 18 cannot).
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, supportsChat, supportsRoles, supportsSessionMcp, type ClientError, type RoleId, type DaemonClient, type ModelInfo, type PermissionMode } from "@code-gremlin/client";
import { setDraftText, useNewSessionDraft } from "./draft";
import { trackSent } from "./sent";
import { useConnection, useDaemonClient, useDaemonState, useModels, useSessions } from "@code-gremlin/client/react";
import { useDaemonKnowsModes, useModeControl } from "@/features/permissions/ModeControl";
import { useDefaultsStore } from "@/features/settings/defaults/defaultsStore";
import { settingsActions } from "@/features/settings/settingsStore";
import { ChatCard } from "@/features/chat/ChatCard";
import { Button, Toggle } from "@/ui";
import cs from "./Composer.module.css";
import { ComposerFrame, Spacer, type ComposerFrameHandle } from "./ComposerFrame";
import { lastUsedModel, useModelCatalog, type ModelCatalog, type ModelRef } from "./catalog";
import { attachmentsOf, preparingOf, promptImages, setAttachments, useAttachmentsStore } from "./attachments";
import { AttachmentStrip, useImageAttach, useImagesSupported } from "./ImageAttach";
import { AttachButton, FolderButton, KeyHint, ModelButton, PickModelButton, SendButton } from "./controls";
import { catalogDotState } from "./ModelDot";
import { enterAction } from "./keys";
import { ComposerBar, ComposerColumn, ComposerWrap, EmptyChat } from "./layout";
import { ModelLoadLine } from "./ModelLoadLine";
import { contextLabel, ModelMenu } from "./ModelMenu";
import { folderName, homeDir, tildePath, useDismiss } from "./models";
import { gitErrorKind, GitErrorActions, GitInitDialog } from "./GitInit";
import { ChipModelDefault, Field, ModelValue, ModeValue, NewSessionForm, ProjectValue, ValueText } from "./NewSessionForm";
import f from "./NewSessionForm.module.css";
import { SHORTCUTS } from "@/app/shortcuts";
import { useRoleControl } from "@/features/roles/RoleControl";
import { lastMcpOff, mcpOffToSend, saveLastMcpOff, useMcpControl, useMcpPicks } from "@/features/mcp-session/McpControl";
import { baseRoleOf, offForWindow, rolesFor, useRoles, useRoleText } from "@/features/roles/roles";
import { roleCreateErrorText } from "@/features/roles/SessionRole";

/** The model list opened by itself on the first launch already (DESIGN-SPEC 10); once per app run. */
let autoOpened = false;

/** Test hook: forget that the list opened by itself. */
export function resetFirstLaunchMenu() {
  autoOpened = false;
}


export interface NewSessionChatProps {
  /** Chat header content and its row padding (GUI-012). */
  header?: ReactNode;
  headerStyle?: CSSProperties;
  /** The «Нет связи с демоном» strip and the dimmed transcript area (GUI-015). */
  banner?: ReactNode;
  offline?: boolean;
  /** Project folder when the new session is opened in a known project (screen 4). */
  cwd?: string | null;
  /** Changes with each project «+» (POLISH-109): the folder goes back to `cwd` even when it is the same. */
  cwdSeq?: number;
  /** The session exists (it is in `sessions`); open it. */
  onCreated(sessionId: string): void;
  /** The «Чат» mode's new chat (POLISH-113): no folder, no chip model, a chat session. `cwd` is ignored. */
  chat?: boolean;
}

export function NewSessionChat({ header, headerStyle, banner, offline, cwd: cwdIn, cwdSeq, onCreated, chat = false }: NewSessionChatProps) {
  const cwd = chat ? null : cwdIn;
  const { t } = useTranslation();
  const client = useDaemonClient();
  const models = useModels();
  const sessions = useSessions();
  const connected = useConnection().status === "connected";
  const catalog = useModelCatalog();
  const groups = catalog.groups;
  const home = homeDir();

  const [pickedFolder, setFolder] = useState<string | null>(cwd ?? null);
  // A chat has no folder (POLISH-113): one picked on the project screen before a switch counts for nothing here.
  const folder = chat ? null : pickedFolder;
  // «Работать в текущей ветке» (in-place, chips.md Decisions: only by an explicit choice, for this folder).
  const [inPlace, setInPlace] = useState(false);
  // Permission mode of the new session (CONN-038): the daemon's default for new sessions (Авто unless
  // changed in settings) until the user picks one; only a picked mode goes into `create`.
  const defaultMode = useDaemonState((st) => st.permissionRules?.defaultMode) ?? "auto";
  const [pickedMode, setPickedMode] = useState<PermissionMode | null>(null);
  // A daemon without modes runs in Bypass whatever is picked (POLISH-065): it shows so, with no choice.
  const knowsModes = useDaemonKnowsModes();
  const mode = knowsModes ? (pickedMode ?? defaultMode) : "bypass";
  const pickMode = knowsModes ? setPickedMode : undefined;
  useEffect(() => {
    setFolder(cwd ?? null);
    setInPlace(false);
    setFolderAsked(false);
    // A «git init» failure was about the folder before.
    setGitInitError(null);
  }, [cwd, cwdSeq, chat]);
  // The mode of this screen now: a `create` sent in the other mode does not take over this one (POLISH-113).
  const latestChat = useRef(chat);
  latestChat.current = chat;
  // «Модель для чипов»: null is «как у сессии», undefined is no choice yet (the default from the settings).
  const [chipPicked, setChipPicked] = useState<ModelRef | null | undefined>(undefined);
  const [chipMenuOpen, setChipMenuOpen] = useState(false);
  // «git init» after `not_git_repo`: the warning dialog and its error. The command in flight counts as
  // `creating` (shared draft state), so the text cannot change before the `create` that follows it.
  const [gitInitAsk, setGitInitAsk] = useState(false);
  const [gitInitError, setGitInitError] = useState<ClientError | null>(null);
  const { text, creating, error, errorCwd } = useNewSessionDraft();
  const setText = setDraftText;
  // Whether this form is still on screen when `create` answers.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [picked, setPicked] = useState<ModelRef | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // A model server switched on since the last look shows at once (CONN-134): when the form opens (or the
  // link comes back) and when a model menu opens; the daemon also looks every 12 s while a window is open.
  useEffect(() => {
    if (connected) client.recheckServers();
  }, [client, connected]);
  useEffect(() => {
    if (menuOpen || chipMenuOpen) client.recheckServers();
  }, [client, menuOpen, chipMenuOpen]);
  const frame = useRef<ComposerFrameHandle>(null);
  // A project «+» while the form is on screen (POLISH-109): the text field takes the keyboard again,
  // as it does when the form opens. Not on the first render: autoFocus does that.
  const seqSeen = useRef(cwdSeq);
  const latestSeq = useRef(cwdSeq);
  latestSeq.current = cwdSeq;
  useEffect(() => {
    if (seqSeen.current === cwdSeq) return;
    seqSeen.current = cwdSeq;
    frame.current?.focus();
  }, [cwdSeq]);

  // Defaults from the settings (CONN-039), on any connection (CONN-040).
  const defaults = useDefaultsStore();
  // A reference its connection lists now, as the catalog names it; else null.
  const listed = (ref: ModelRef | null | undefined): ModelRef | null => {
    const found = catalog.find(ref);
    return found ? { connectionId: found.entry.id, modelId: found.model.id } : null;
  };
  // The user's choice; before any choice the default from the settings, else the last used model. A
  // choice its server no longer lists leaves no model (never a silent switch to another one).
  // A saved default whose connection is still being scanned waits for it (no other model meanwhile).
  const mainPending = !picked && catalog.pending(defaults.model);
  const model = picked ? listed(picked) : (listed(defaults.model) ?? (mainPending ? null : lastUsedModel(sessions, catalog)));
  const info = catalog.find(model)?.model;
  // A chip model its server no longer lists falls back to the session's model; before any choice, the default.
  const chipPending = chipPicked === undefined && catalog.pending(defaults.chipModel);
  const chipModel = listed(chipPicked === undefined ? defaults.chipModel : chipPicked);
  const chipInfo = catalog.find(chipModel)?.model;
  const connectionOf = (ref: ModelRef) => catalog.connection(ref.connectionId);
  // A daemon from before M4 (POLISH-066): connected, and its `init` had no connections. Before the first
  // `init` the list is not there either, which says nothing about the daemon.
  const outdated = catalog.legacy && connected;
  // Some server answers: else the model field says the servers are off.
  const anyOnline = catalog.entries.some((e) => e.online);

  // First launch (no sessions yet, no model): the list opens by itself, once per app run.
  const firstLaunch = !cwd && connected && models.loaded && sessions.length === 0 && !model;
  useEffect(() => {
    if (!firstLaunch || autoOpened) return;
    autoOpened = true;
    setMenuOpen(true);
  }, [firstLaunch]);

  // A chat (POLISH-113) needs a daemon that makes them; a project session needs its folder.
  const chatOk = useDaemonState((st) => supportsChat(st.protocol));
  const placeOk = chat ? chatOk : !!folder;
  // The first message's pictures (POLISH-176): the new session's draft; none taken while `create` is on its way.
  const imagesOk = useImagesSupported();
  const attach = useImageAttach(null, imagesOk && !creating);
  const sees = info ? info.capabilities?.vision === true : null;
  const hasContent = text.trim() !== "" || attach.attachments.length > 0;
  // The role of the new session (ROLE-187): the base role of its kind until the user picks one; only a picked role
  // goes into `create`. A pick this kind of session or this model cannot have shows (and sends) the base role instead.
  const allRoles = useRoles();
  const roleText = useRoleText();
  // By the screen, not the folder: a project screen without its folder yet starts nothing until one is picked.
  const roleKind = chat ? "chat" : "code";
  const kindRoles = allRoles ? rolesFor(allRoles, roleKind) : [];
  const [pickedRole, setPickedRole] = useState<RoleId | null>(null);
  const roleWindow = info?.contextWindow;
  const pickedInfo = kindRoles.find((r) => r.id === pickedRole);
  const pickedOk = !!pickedInfo && !offForWindow(pickedInfo, roleWindow);
  const role = pickedOk ? pickedRole : allRoles ? baseRoleOf(allRoles, roleKind) : null;
  const roleInfo = kindRoles.find((r) => r.id === role);
  const showRole = !!allRoles && !!role && kindRoles.length > 1;
  // The MCP servers of the new session (MCP-184): those off in the last session of this kind stay off.
  const mcpKind = chat ? "chat" : "code";
  const [mcpOff, setMcpOff] = useState<string[]>(() => lastMcpOff(mcpKind, folder));
  useEffect(() => setMcpOff(lastMcpOff(mcpKind, folder)), [mcpKind, folder]);
  const mcpPicks = useMcpPicks(chat ? { chat: true } : { chat: false, cwd: folder });
  // Without a folder no chip model is sent: its connection's scan is not waited for.
  const canStart = connected && !!model && (!chipPending || !folder) && placeOk && hasContent && !creating && !attach.preparing;
  // The project folder is the only thing missing (POLISH-208): the grey send button says so, and a send asks for one.
  // A chip model still being scanned would hold the send after the pick too: no hint then (codex round 1).
  const needsFolder = !chat && !folder && connected && !!model && !chipPending && hasContent && !creating && !attach.preparing;
  // «Выбрать папку» stands out after such a send until a folder is there.
  const [folderAsked, setFolderAsked] = useState(false);

  /**
   * `create`; `placeIn` overrides the toggle (the «Работать в папке» action of a git error). `afterInit`:
   * called by «git init», which already holds `creating`.
   */
  const start = async (placeIn = inPlace, afterInit = false) => {
    const draft = useNewSessionDraft.getState();
    const prompt = draft.text;
    const images = promptImages(attachmentsOf(useAttachmentsStore.getState(), null));
    // Read now, not from the render: the daemon may have been replaced since.
    const chatNow = chat && supportsChat(client.getState().protocol);
    if (!connected || !model || (chipPending && !chat) || (chat ? !chatNow : !folder) || (!prompt.trim() && images.length === 0) || preparingOf(null) > 0 || (draft.creating && !afterInit)) {
      // After «git init» the draft is held by this call: let it go.
      if (afterInit) useNewSessionDraft.setState({ creating: false });
      return;
    }
    useNewSessionDraft.setState({ creating: true, error: null, errorCwd: null });
    setGitInitError(null);
    // A project «+» after this point asks for another new session: this one stays in the sidebar. So does a switch
    // of the sidebar mode (POLISH-113).
    const seq = latestSeq.current;
    const sentAsChat = chat;
    const sameScreen = () => latestSeq.current === seq && latestChat.current === sentAsChat;
    // Before the command leaves: the daemon stamps the first message when it takes it (POLISH-225).
    const sentAt = Date.now();
    // Only the servers listed for it (MCP-184).
    const sentMcpOff = mcpOffToSend(mcpOff, mcpPicks.picks);
    try {
      const id = await client.create({
        // A chat has no folder (POLISH-113); no chips there, so no chip model.
        ...(chat || !folder ? { chat: true } : { cwd: folder }),
        prompt,
        model: model.modelId,
        // A model of another connection starts the session on it (CONN-040).
        ...(catalog.legacy ? {} : { connectionId: model.connectionId }),
        ...(!chat && folder && placeIn ? { inPlace: true } : {}),
        ...(!chat && folder && chipModel ? { chipModel: chipModel.modelId, ...(catalog.legacy ? {} : { chipConnectionId: chipModel.connectionId }) } : {}),
        ...(pickedMode && knowsModes ? { permissionMode: pickedMode } : {}),
        ...(pickedOk && pickedRole && supportsRoles(client.getState().protocol) ? { role: pickedRole } : {}),
        ...(sentMcpOff.length > 0 && supportsSessionMcp(client.getState().protocol) ? { mcpOff: sentMcpOff } : {}),
        ...(images.length > 0 ? { images } : {}),
      });
      // The first message shows in the new transcript at once, while its turn prepares (a cold model loads, POLISH-225).
      trackSent(client, id, prompt, images, { reqId: null, sentAt });
      saveLastMcpOff(sentAsChat ? "chat" : "code", sentAsChat ? null : folder, sentMcpOff);
      useNewSessionDraft.setState({ text: "", creating: false });
      setAttachments(null, []);
      // The user may have opened another session meanwhile, or asked for a new one in a project with
      // its «+» (POLISH-109): the new one is in the sidebar then.
      if (mounted.current && sameScreen()) onCreated(id);
    } catch (e) {
      // After a project «+» (POLISH-109) the form is about another project: its failure is not shown there.
      if (!sameScreen()) {
        useNewSessionDraft.setState({ creating: false });
        return;
      }
      useNewSessionDraft.setState({ creating: false, error: e instanceof CommandError ? e.error : { code: "internal", detail: String(e) }, errorCwd: chat ? null : folder });
    }
  };

  const pickFolder = async () => {
    const path = await window.agent?.pickFolder(folder ?? undefined);
    if (!path) return;
    setFolder(path);
    // In-place was chosen for the old folder; a git error was about it.
    setInPlace(false);
    if (gitErrorKind(useNewSessionDraft.getState().error)) useNewSessionDraft.setState({ error: null, errorCwd: null });
    setGitInitError(null);
  };

  /** A send with the folder as the only thing missing (POLISH-208): the picker, never a send; the draft stays. */
  const pickingFolder = useRef(false);
  const askFolder = async () => {
    setFolderAsked(true);
    if (pickingFolder.current) return;
    pickingFolder.current = true;
    try {
      await pickFolder();
    } finally {
      pickingFolder.current = false;
    }
    frame.current?.focus();
  };

  /** «Работать в папке»: on screen 4 it turns the switch on (seen there); without the form it is one-shot. */
  const workInFolder = () => {
    if (cwd) setInPlace(true);
    void start(true);
  };

  const confirmGitInit = async () => {
    const draft = useNewSessionDraft.getState();
    // Nothing could start after it (the model went away, the link dropped): no repository either.
    const pictures = attachmentsOf(useAttachmentsStore.getState(), null).length;
    if (!connected || !model || !folder || (!draft.text.trim() && pictures === 0) || draft.creating) return;
    useNewSessionDraft.setState({ creating: true });
    try {
      await client.gitInit(folder);
    } catch (e) {
      const err: ClientError = e instanceof CommandError ? e.error : { code: "internal", detail: String(e) };
      // Someone made it a repository meanwhile: nothing left to do but start.
      if (err.code !== "already_git_repo") {
        useNewSessionDraft.setState({ creating: false });
        setGitInitAsk(false);
        setGitInitError(err);
        return;
      }
    }
    setGitInitAsk(false);
    setInPlace(false);
    await start(false, true);
  };

  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useDismiss(menuOpen, menuRef, closeMenu, toggleRef);
  const menu = (className: string, placement: "above" | "below") =>
    menuOpen ? (
      <div ref={menuRef}>
        <ModelMenu
          className={className}
          placement={placement}
          groups={groups}
          selected={model}
          onSelect={(ref) => {
            setPicked(ref);
            // Into memory at once (CONN-120): the session's first turn finds it loaded.
            client.autoloadModel(ref);
            setMenuOpen(false);
            frame.current?.focus();
          }}
          onRediscover={() => rediscover(client, catalog)}
          onAddConnection={
            outdated
              ? undefined
              : () => {
                  setMenuOpen(false);
                  settingsActions.open("connections");
                }
          }
          onSetupServer={
            outdated
              ? undefined
              : (server) => {
                  setMenuOpen(false);
                  settingsActions.openNewConnection(server);
                }
          }
          notice={outdated ? t("connectionKind.outdated") : undefined}
          onClose={() => {
            setMenuOpen(false);
            toggleRef.current?.focus();
          }}
        />
      </div>
    ) : null;

  // The mode dropdown: a field of the form (screen 4, menu below it) or in the row under the composer.
  const formMode = useModeControl(mode, creating ? undefined : pickMode, {
    placement: "below",
    render: ({ open, toggle, ref }) => <ModeValue ref={ref} mode={mode} open={open} onClick={creating || !pickMode ? undefined : toggle} />,
  });
  const rowMode = useModeControl(mode, pickMode, { title: knowsModes ? undefined : t("modeMenu.unsupported") });
  // The role dropdown (ROLE-187): a field of the form or next to the mode in the row.
  const pickRole = (r: RoleId) => {
    setPickedRole(r);
    frame.current?.focus();
  };
  const formRole = useRoleControl({ roles: kindRoles, role: role ?? "coder", window: roleWindow, onChange: creating ? undefined : pickRole, placement: "below", field: true });
  const rowRole = useRoleControl({ roles: kindRoles, role: role ?? "coder", window: roleWindow, onChange: creating ? undefined : pickRole });
  // The MCP servers (MCP-184): next to the role in the row, or a field of the form (screen 4, codex round 1).
  // Remembered once the session is made, not for a draft left behind (codex round 2).
  const pickMcp = creating ? undefined : (off: string[]) => setMcpOff(off);
  const rowMcp = useMcpControl({ picks: mcpPicks.picks, off: mcpOff, onOpen: mcpPicks.refresh, onChange: pickMcp });
  const formMcp = useMcpControl({ picks: mcpPicks.picks, off: mcpOff, onOpen: mcpPicks.refresh, onChange: pickMcp, placement: "below" });

  const chipMenuRef = useRef<HTMLDivElement>(null);
  const chipToggleRef = useRef<HTMLButtonElement>(null);
  const closeChipMenu = useCallback(() => setChipMenuOpen(false), []);
  useDismiss(chipMenuOpen, chipMenuRef, closeChipMenu, chipToggleRef);
  const chipMenu = chipMenuOpen ? (
    <div ref={chipMenuRef}>
      <ModelMenu
        className={f.menuBelow}
        placement="below"
        groups={groups}
        selected={chipModel}
        defaultOption={{
          label: t("newSessionM3.chipModelDefault"),
          onSelect: () => {
            setChipPicked(null);
            setChipMenuOpen(false);
            frame.current?.focus();
          },
        }}
        onSelect={(ref) => {
          setChipPicked(ref);
          setChipMenuOpen(false);
          frame.current?.focus();
        }}
        onRediscover={() => rediscover(client, catalog)}
        onAddConnection={
          outdated
            ? undefined
            : () => {
                setChipMenuOpen(false);
                settingsActions.open("connections");
              }
        }
        onSetupServer={
          outdated
            ? undefined
            : (server) => {
                setChipMenuOpen(false);
                settingsActions.openNewConnection(server);
              }
        }
        notice={outdated ? t("connectionKind.outdated") : undefined}
        onClose={() => {
          setChipMenuOpen(false);
          chipToggleRef.current?.focus();
        }}
      />
    </div>
  ) : null;

  // A git error offers its actions only for the folder it was about (the draft outlives the form).
  const gitKind = gitErrorKind(error);
  const gitHere = gitKind !== null && errorCwd === folder;
  // A daemon too old for chats says so first: an error left by the project screen is not about this (codex round 2).
  const errorText = chat && connected && !chatOk
    ? t("chatMode.unsupported")
    : gitInitError
    ? t("newSessionM3.gitInitFailed", { code: gitInitError.code })
    : gitKind
      ? gitHere
        ? t(`newSessionM3.${gitKind}`)
        : null
      : error
        ? (roleCreateErrorText(t, error) ?? t(`newSession.errors.${errorKey(error)}`, { code: error.code }))
        : null;
  const errorLine = errorText && (
    <div className={cs.error}>
      {errorText}
      {gitHere && gitKind && (
        <GitErrorActions kind={gitKind} disabled={!canStart} onGitInit={() => setGitInitAsk(true)} onWorkInFolder={workInFolder} />
      )}
    </div>
  );
  const gitInitDialog =
    gitInitAsk && folder ? (
      <GitInitDialog folder={folderName(folder)} pending={creating} onConfirm={() => void confirmGitInit()} onCancel={() => setGitInitAsk(false)} />
    ) : null;

  if (cwd) {
    // Screen 4: the form. ↵ is a new line here, ⌘↵ starts («⌘↵» next to «Начать»).
    const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (enterAction(e) !== "queue") return;
      e.preventDefault();
      void start();
    };
    const hintOf = (m: ModelInfo | undefined) =>
      m ? t(`newSession.${modelHintKey(m)}`, { size: t("modelMenu.context", { value: contextLabel(m.contextWindow) }) }) : undefined;
    return (
      <ChatCard
        header={header}
        headerStyle={headerStyle}
        banner={banner}
        offline={offline}
        transcript={
          <NewSessionForm
            title={t("newSession.title", { project: folderName(folder ?? cwd) })}
            subtitle={inPlace ? undefined : t("newSessionM3.subtitle")}
            fields={
              <>
                <Field label={t("newSession.project")}>
                  <ProjectValue name={folderName(folder ?? cwd)} path={tildePath(folder ?? cwd, home)} onPickFolder={() => void pickFolder()} />
                </Field>
                <Field
                  label={t("newSession.model")}
                  hint={!model && !anyOnline ? t("newSession.hintOffline") : hintOf(info)}
                  hintError={!model && !anyOnline}
                >
                  <div className={f.anchor}>
                    {model ? (
                      <ModelValue
                        model={model.modelId}
                        connection={connectionOf(model).name}
                        online={connectionOf(model).online}
                        state={catalogDotState(catalog, model)}
                        onClick={() => setMenuOpen((o) => !o)}
                        ref={toggleRef}
                      />
                    ) : (
                      <PickModelButton ref={toggleRef} open={menuOpen} onClick={() => setMenuOpen((o) => !o)} />
                    )}
                    {menu(f.menuBelow, "below")}
                  </div>
                </Field>
                <Field label={t("newSessionM3.chipModel")} hint={hintOf(chipInfo)}>
                  <div className={f.anchor}>
                    {chipModel ? (
                      <ModelValue
                        ref={chipToggleRef}
                        model={chipModel.modelId}
                        connection={connectionOf(chipModel).name}
                        dot={false}
                        onClick={() => setChipMenuOpen((o) => !o)}
                      />
                    ) : (
                      <ChipModelDefault ref={chipToggleRef} label={t("newSessionM3.chipModelDefault")} onClick={() => setChipMenuOpen((o) => !o)} />
                    )}
                    {chipMenu}
                  </div>
                </Field>
                <Field label={t("newSession.permissions")}>
                  <div className={f.anchor}>
                    {formMode.button}
                    {formMode.menu}
                  </div>
                </Field>
                {showRole && (
                  <Field label={t("roles.field")} hint={roleInfo ? roleText(roleInfo).description : undefined}>
                    <div className={f.anchor}>
                      {formRole.button}
                      {formRole.menu}
                    </div>
                  </Field>
                )}
                {formMcp.button && (
                  <Field label={t("mcpSession.field")} hint={t("mcpSession.title")}>
                    <div className={f.anchor}>
                      {formMcp.button}
                      {formMcp.menu}
                    </div>
                  </Field>
                )}
                <Field label={t("newSessionM3.branch")} hint={t(inPlace ? "newSessionM3.inPlaceOn" : "newSessionM3.inPlaceOff")}>
                  <Toggle checked={inPlace} onChange={setInPlace} label={t("newSessionM3.inPlace")} disabled={creating} />
                  <ValueText onClick={creating ? undefined : () => setInPlace((v) => !v)}>{t("newSessionM3.inPlace")}</ValueText>
                </Field>
              </>
            }
            composer={
              <div>
                <ModelLoadLine model={model} />
                <ComposerFrame
                  ref={frame}
                  readOnly={creating}
                  value={text}
                  onChange={setText}
                  placeholder={t("composer.placeholderNew")}
                  minTextHeight={60}
                  onKeyDown={onKeyDown}
                  dimmed={!connected}
                  autoFocus
                  top={<AttachmentStrip attach={attach} noVision={sees === false} />}
                  onPaste={attach.onPaste}
                  dropHandlers={attach.dropHandlers}
                  dragging={attach.dragging}
                  controls={
                    <>
                      {imagesOk && (
                        <>
                          <AttachButton onClick={attach.pick} disabled={creating || !connected} />
                          {attach.input}
                        </>
                      )}
                      <Spacer />
                      <KeyHint>{SHORTCUTS.start}</KeyHint>
                      <Button variant="primary" disabled={!canStart} onClick={() => void start()}>
                        {t("composer.start")}
                      </Button>
                    </>
                  }
                />
                {errorLine}
                {gitInitDialog}
              </div>
            }
          />
        }
      />
    );
  }

  // Screen 20: first launch or a new session outside a project. ↵ starts.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!enterAction(e)) return;
    e.preventDefault();
    void (needsFolder ? askFolder() : start());
  };
  return (
    <ChatCard
      header={header}
      headerStyle={headerStyle}
      banner={banner}
      offline={offline}
      transcript={<EmptyChat text={t(chat ? "chatMode.emptyChat" : "newSession.emptyChat")} />}
      composer={
        <ComposerWrap>
          <ModelLoadLine model={model} />
          <ComposerColumn
            overlay={
              <>
                {menu(cs.menuAbove, "above")}
                {rowMode.menu}
                {showRole && rowRole.menu}
                {rowMcp.menu}
              </>
            }
          >
            <ComposerFrame
              ref={frame}
              readOnly={creating}
              value={text}
              onChange={setText}
              placeholder={t(chat ? "chatMode.placeholder" : "composer.placeholderNew")}
              onKeyDown={onKeyDown}
              dimmed={!connected}
              autoFocus
              top={<AttachmentStrip attach={attach} noVision={sees === false} />}
              onPaste={attach.onPaste}
              dropHandlers={attach.dropHandlers}
              dragging={attach.dragging}
              leading={
                imagesOk ? (
                  <>
                    <AttachButton onClick={attach.pick} disabled={creating || !connected} />
                    {attach.input}
                  </>
                ) : undefined
              }
              send={
                <SendButton
                  state={!connected ? "disabled" : canStart ? "ready" : "empty"}
                  onSend={() => void start()}
                  blocked={needsFolder ? { hint: t("newSession.needsFolder"), onClick: () => void askFolder() } : undefined}
                />
              }
            />
            <ComposerBar
              dimmed={!connected}
              left={
                <>
                  {rowMode.button}
                  {showRole && rowRole.button}
                  {rowMcp.button}
                  {/* A chat has no folder (POLISH-113). */}
                  {!chat && (
                    <FolderButton label={folder ? folderName(folder) : undefined} highlight={folderAsked && !folder} onClick={() => void pickFolder()} />
                  )}
                </>
              }
              right={
                model ? (
                  <ModelButton
                    ref={toggleRef}
                    model={model.modelId}
                    connection={connectionOf(model).name}
                    online={connectionOf(model).online}
                    dot={catalogDotState(catalog, model)}
                    open={menuOpen}
                    onClick={() => setMenuOpen((o) => !o)}
                  />
                ) : (
                  <PickModelButton ref={toggleRef} open={menuOpen} onClick={() => setMenuOpen((o) => !o)} />
                )
              }
            />
          </ComposerColumn>
          {errorLine}
          {gitInitDialog}
        </ComposerWrap>
      }
    />
  );
}

/**
 * «Найти серверы снова»: the search on 127.0.0.1 and a new scan of every connection (a server that came up,
 * a remote endpoint the daemon does not poll); a daemon from before M4 only looks at its one server again.
 */
export function rediscover(client: DaemonClient, catalog: ModelCatalog) {
  if (catalog.legacy) {
    void client.refreshModels().catch(() => {});
    return;
  }
  void client.findServers().catch(() => {});
  for (const c of client.getState().connections.list) void client.scanModels(c.id).catch(() => {});
}

/** The hint under a model: loaded or not with its context, or the context alone. */
function modelHintKey(m: ModelInfo): "hintLoaded" | "hintNotLoaded" | "hintContext" {
  return m.loaded === true ? "hintLoaded" : m.loaded === false ? "hintNotLoaded" : "hintContext";
}

/** Error codes with their own text; the rest share one. */
function errorKey(error: ClientError): "noModel" | "notConnected" | "connectionLost" | "llmUnreachable" | "shuttingDown" | "other" {
  switch (error.code) {
    case "no_model":
      return "noModel";
    case "not_connected":
      return "notConnected";
    case "connection_lost":
      return "connectionLost";
    case "llm_unreachable":
      return "llmUnreachable";
    case "shutting_down":
      return "shuttingDown";
    default:
      return "other";
  }
}

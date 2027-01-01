// The right panel connected to the client and the open session (GUI-015): tab «Среда» with the blocks
// M2 has data for. «Среда»: this computer, the project and where it lives, the session's branch and worktree
// (PANEL-091), the model and its connection. «Контекст» (PANEL-090): the fill the daemon measures, hidden
// without it (an older daemon). «Инструменты» (PANEL-091): calls by tool from the open transcript.
// «Изменения» (PANEL-093): a block and a tab of their own. «Терминал» (PANEL-094): the user's shells in the
// session's folder. «Главы» (PANEL-092): the session's chapters, from the first one on (an older daemon has none);
// a click scrolls the transcript to the chapter's start. «Группы инструментов» (TOOL-173): the tool groups on in the
// session with their cost in tokens, hidden without any. «Субагенты» (CHIP-218): the session's running background
// helpers by name, hidden without any.
import { useEffect, useMemo, useState } from "react";
import { Cable, Cpu, Diff, FileCode2, Folder, FolderGit2, GitBranch, Globe, Laptop, List, Split, Terminal, Workflow } from "lucide-react";
import { useTranslation } from "react-i18next";
import { supportsCanvas, supportsCompactAt, supportsConnectors, type SessionMeta } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useSession } from "@code-gremlin/client/react";
import { reconnectCount } from "@/features/settings/connectors/phase";
import { useConnectorLogins } from "@/features/settings/connectors/starts";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { canCompact, compactSession } from "@/features/compaction/actions";
import { useOpenSessionId } from "@/app/openSession";
import { useModelCatalog } from "@/features/composer/catalog";
import { splitPath, tildify } from "@/features/sidebar/tree";
import { ContextBlock } from "./ContextBlock";
import { ToolsBlock } from "./ToolsBlock";
import { ToolGroupsBlock } from "./ToolGroupsBlock";
import { SubagentsBlock, runningSubagents } from "./SubagentsBlock";
import { sessionToolGroups } from "@/features/tool-groups/groups";
import { ChaptersBlock } from "@/features/chapters/ChaptersBlock";
import { requestChapterJump, setActiveChapter, useActiveChapter } from "@/features/chapters/jump";
import { countToolCalls } from "./toolCounts";
import { EnvRow, PanelBlock, PanelBody, PanelTab, PanelTabRow, RightPanel } from "./RightPanel";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { isChatSession } from "@/features/sidebar/chatMode";
import { ConnectedChipTab } from "@/features/chips/ChipTab";
import { ChangesBlock, ChangesSummary, ChangesTab, useChangesAvailable, useChangesFeed } from "@/features/changes/Changes";
import { changesActions, useChangesEntry } from "@/features/changes/store";
import { TerminalTab, TerminalTabStrip } from "@/features/terminal/TerminalTab";
import { HtmlPreviewTab } from "@/features/html-preview/HtmlPreviewTab";
import { CanvasTab } from "@/features/canvas/CanvasTab";
import { CanvasHeaderSlot } from "@/features/canvas/headerToolbar";
import { BrowserTab, BrowserTabStrip } from "@/features/browser/BrowserTab";
import { browserAvailable } from "@/features/browser/store";
import { lastPart } from "@/paths";
import { PANEL_WIDTH, panelActions, panelMaxWidth, panelWidth, usePanelStore, type PanelTabId } from "./panelStore";

function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setWidth(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return width;
}

/** Width of the panel in this window, the same on every tab (DESIGN-SPEC 8, Decisions, DES-148: 320 by default, 280 to `panelMaxWidth`). */
export function useRightPanelWidth(): { width: number; max: number } {
  const stored = usePanelStore((x) => x.width);
  const windowWidth = useWindowWidth();
  const sidebarOpen = useSidebarStore((x) => !x.collapsed);
  return { width: panelWidth(stored, windowWidth, sidebarOpen), max: panelMaxWidth(windowWidth, sidebarOpen) };
}

/**
 * The tab the panel shows: «Чип» for an open chip, else the picked one («Изменения» only where there are changes,
 * «Терминал» for an open session).
 */
function usePanelTab(): PanelTabId {
  const session = useSession(useOpenSessionId());
  const picked = usePanelStore((x) => x.tab);
  const changes = useChangesAvailable(session);
  const preview = usePreviewTarget(session?.id ?? null);
  const canvas = useCanvasAvailable(session);
  // An HTML file of this session (DES-144), in any session: a chip and a chat too.
  if (picked === "preview" && preview) return "preview";
  // The browser (BRW-154): one per window, so in any session, the new session screen too.
  if (picked === "browser" && browserAvailable()) return "browser";
  // The canvas (CNV-169): of any session, a chip and a chat too.
  if (picked === "canvas" && canvas) return "canvas";
  if (session?.parentId) return "chip";
  // A chat (POLISH-113): «Среда» alone.
  if (isChatSession(session)) return "env";
  if (picked === "terminal" && session && terminalAvailable()) return "terminal";
  return picked === "changes" && changes ? "changes" : "env";
}

/** Whether «Холст» (CNV-169) is there: an open session and a daemon that keeps canvases. */
function useCanvasAvailable(session: SessionMeta | undefined | null): boolean {
  const supported = useDaemonState((st) => supportsCanvas(st.protocol));
  return !!session && supported;
}

/** The file of «Просмотр» (DES-144) when it belongs to the open session, else null. */
function usePreviewTarget(sessionId: string | null) {
  return usePanelStore((x) => (x.preview && sessionId && x.preview.sessionId === sessionId ? x.preview : null));
}

/** Each tab's icon in the chat header and the key of its name (BRW-160): the tooltip and `aria-label` (no heading since POLISH-165). */
const TABS = {
  env: { icon: List, name: "rightPanel.tabs.env" },
  changes: { icon: Diff, name: "changes.tab" },
  terminal: { icon: Terminal, name: "terminal.tab" },
  preview: { icon: FileCode2, name: "htmlPreview.tab" },
  browser: { icon: Globe, name: "browser.tab" },
  canvas: { icon: Workflow, name: "canvas.tab" },
  chip: { icon: Split, name: "chipTab.tab" },
} as const satisfies Record<PanelTabId, { icon: unknown; name: string }>;

/**
 * The tabs the panel has in this context, in the row's order (BRW-160): «Чип» for an open chip; else «Среда», then
 * «Изменения» where there are changes, «Терминал» of a session (no chat), «Просмотр» of the session's HTML file, and
 * «Браузер» where main has the browser (not in a plain web page).
 */
function usePanelTabIds(): PanelTabId[] {
  const session = useSession(useOpenSessionId());
  const hasChanges = useChangesAvailable(session);
  const preview = usePreviewTarget(session?.id ?? null);
  const canvas = useCanvasAvailable(session);
  const newChat = useSidebarStore((x) => x.mode === "chat");
  const chat = session ? isChatSession(session) : newChat;
  const ids: PanelTabId[] = [];
  if (session?.parentId) ids.push("chip");
  else {
    ids.push("env");
    if (hasChanges && !chat) ids.push("changes");
    if (session && !chat && terminalAvailable()) ids.push("terminal");
  }
  if (preview) ids.push("preview");
  if (canvas) ids.push("canvas");
  if (browserAvailable()) ids.push("browser");
  return ids;
}

/**
 * The panel's tabs at the right end of the chat header (POLISH-168, in place of the panel button): a click opens the
 * panel on that tab, a click on the open tab closes it; none is lit while the panel is closed. Also loads the open
 * session's changes (PANEL-093), panel open or not: the «Изменения» icon shows where there are some.
 */
export function ConnectedPanelTabs() {
  const { t } = useTranslation();
  const session = useSession(useOpenSessionId());
  const open = usePanelStore((x) => x.open);
  // Again when the panel shows (opened, or back from Settings, which hide it): what changed in the folder meanwhile
  // (an editor, a branch switch) shows.
  const settingsOpen = useSettingsStore((x) => x.open);
  useChangesFeed(session, open && !settingsOpen);
  const ids = usePanelTabIds();
  const shown = usePanelTab();
  const active = open && ids.includes(shown) ? shown : null;
  return (
    <PanelTabRow>
      {ids.map((id, i) => (
        <PanelTab
          key={id}
          icon={TABS[id].icon}
          label={t(TABS[id].name)}
          active={id === active}
          focusable={active ? id === active : i === 0}
          onClick={() => panelActions.pick(id, shown)}
        />
      ))}
    </PanelTabRow>
  );
}

/** The browser's page with the user's SearXNG for the address bar's searches (settings, «Web»). */
function ConnectedBrowserTab() {
  const searxngUrl = useDaemonState((st) => st.web.settings?.searxngUrl ?? null);
  return <BrowserTab searxngUrl={searxngUrl} />;
}

/** Shells need main (Electron): not in a plain browser. */
const terminalAvailable = () => !!window.agent?.terminal;

export interface ConnectedRightPanelProps {
  offline?: boolean;
}

/**
 * Without an open session (the new session screen) only «Этот компьютер»: the form's folder and
 * model are a draft until the session exists.
 */
export function ConnectedRightPanel({ offline }: ConnectedRightPanelProps) {
  const { t } = useTranslation();
  const openId = useOpenSessionId();
  const session = useSession(openId);
  const catalog = useModelCatalog();
  const collapsed = usePanelStore((x) => x.collapsed.includes("env"));
  const contextCollapsed = usePanelStore((x) => x.collapsed.includes("context"));
  const toolsCollapsed = usePanelStore((x) => x.collapsed.includes("tools"));
  const chaptersCollapsed = usePanelStore((x) => x.collapsed.includes("chapters"));
  const toolGroupsCollapsed = usePanelStore((x) => x.collapsed.includes("toolGroups"));
  const subagentsCollapsed = usePanelStore((x) => x.collapsed.includes("subagents"));
  // The chapter the reader is in (POLISH-127): the transcript reports it as it scrolls, a click sets it.
  const activeChapter = useActiveChapter((x) => (x.active && x.active.sessionId === openId ? x.active.n : undefined));
  // The open session's tool calls only (another transcript, still loading the switch, never counts here). Selected
  // alone: a streamed text delta replaces the transcript but keeps `toolCalls`, so it does not rerender the panel.
  const toolCalls = useDaemonState((st) => (st.transcript && st.transcript.sessionId === openId ? st.transcript.toolCalls : null));
  const toolCounts = useMemo(() => (toolCalls ? countToolCalls(toolCalls) : null), [toolCalls]);
  const client = useDaemonClient();
  const connected = useConnection().status === "connected";
  const compactionSupported = useDaemonState((st) => st.compaction.settings !== null);
  const compactAtSupported = useDaemonState((st) => supportsCompactAt(st.protocol));
  const tab = usePanelTab();
  const { width, max } = useRightPanelWidth();
  // Connectors the service no longer takes (LINK-105): a line in «Среда» leads to «Коннекторы».
  const connectorLogins = useConnectorLogins();
  const reconnect = useDaemonState((st) => (supportsConnectors(st.protocol) ? reconnectCount(st.connectors.list, st.mcp.servers, connectorLogins) : 0));
  // The changes (PANEL-093): loaded by the chat header's tabs (`ConnectedPanelTabs`), for the block and the tab.
  const hasChanges = useChangesAvailable(session);
  const changesCollapsed = usePanelStore((x) => x.collapsed.includes("changes"));
  // The branch line: a worktree session's own branch; an in-place one has none in its metadata (the daemon leaves
  // `branch` null), so the branch checked out in its folder, from the changes the panel loads (PANEL-093). None on a
  // detached HEAD, outside git, before the changes come, and for a session without a folder.
  const folderBranch = useChangesEntry(session && session.isolation === "in-place" && !session.scratch && !session.chat ? session.id : null).changes?.branch ?? null;
  const branch = session?.scratch ? null : session?.isolation === "worktree" ? session.branch : folderBranch;

  const root = session ? session.repoRoot : null;
  const home = window.agent?.homeDir || undefined;
  const project = root ? splitPath(root) : null;
  // A chat (POLISH-113), open or new: «Среда» with the model, «Контекст» and «Инструменты»; no computer, folder,
  // branch, worktree, changes or terminal.
  const newChat = useSidebarStore((x) => x.mode === "chat");
  const chat = session ? isChatSession(session) : newChat;

  const preview = usePreviewTarget(session?.id ?? null);
  const subagents = useMemo(() => runningSubagents(session?.subagents), [session?.subagents]);
  const toolGroups = useMemo(() => sessionToolGroups(session?.toolGroups, session?.context), [session?.toolGroups, session?.context]);
  const resize = { width, min: PANEL_WIDTH.min, max, onResize: (w: number, done: boolean) => panelActions.setWidth(w, done) };
  // The browser's tabs (BRW-162), the shells (POLISH-165), the changes' summary (POLISH-167) or the canvas's toolbar
  // (POLISH-231, of a chip too) in the header (alone there since POLISH-168), while their tab is open. The summary keyed
  // by session: a confirmation open for one never lands on another; the canvas's slot too: only that session's canvas
  // draws its toolbar there.
  const changesLead = tab === "changes" && !!session && !session.parentId;
  const lead =
    tab === "browser" && browserAvailable() ? <BrowserTabStrip />
    : tab === "terminal" && session && !session.parentId ? <TerminalTabStrip session={session} />
    : tab === "changes" && session && !session.parentId ? <ChangesSummary key={session.id} session={session} />
    : tab === "canvas" && session ? <CanvasHeaderSlot key={session.id} sessionId={session.id} />
    : undefined;
  if (session?.parentId) {
    return (
      <RightPanel
        offline={offline}
        lead={lead}
        resize={resize}
      >
        {tab === "preview" && preview ? (
          <HtmlPreviewTab target={preview} />
        ) : tab === "canvas" ? (
          <CanvasTab key={session.id} sessionId={session.id} />
        ) : tab === "browser" ? (
          <ConnectedBrowserTab />
        ) : (
          <PanelBody>
            {/* Keyed by chip: a pending merge of another chip never lands on this one. */}
            <ConnectedChipTab key={session.id} chip={session} />
          </PanelBody>
        )}
      </RightPanel>
    );
  }

  return (
    <RightPanel
      offline={offline}
      lead={lead}
      leadFill={changesLead}
      resize={resize}
    >
      {tab === "preview" && preview ? (
        <HtmlPreviewTab target={preview} />
      ) : tab === "canvas" && session ? (
        <CanvasTab key={session.id} sessionId={session.id} />
      ) : tab === "browser" ? (
        <ConnectedBrowserTab />
      ) : tab === "terminal" && session ? (
        <TerminalTab session={session} />
      ) : tab === "changes" && session ? (
        <PanelBody>
          {/* Keyed by session: a confirmation open for one never lands on another. */}
          <ChangesTab key={session.id} session={session} />
        </PanelBody>
      ) : (
      <PanelBody>
        {(!chat || session || reconnect > 0) && (
        <PanelBlock title={t("rightPanel.blocks.env")} collapsed={collapsed} onToggle={() => panelActions.toggleBlock("env")}>
          {!chat && <EnvRow icon={Laptop} label={t("rightPanel.env.computer")} />}
          {!chat && project && <EnvRow icon={Folder} label={project.name} meta={tildify(project.parent, home)} />}
          {/* The branch (see `branch`), then a worktree session's worktree folder. */}
          {!chat && branch && <EnvRow icon={GitBranch} label={branch} mono />}
          {!chat && session?.worktree && (
            <EnvRow icon={FolderGit2} label={t("rightPanel.env.worktree")} meta={worktreeName(session.worktree)} />
          )}
          {session && <EnvRow icon={Cpu} label={session.model.modelId} mono meta={catalog.connection(session.model.connectionId).name} />}
          {reconnect > 0 && (
            <EnvRow
              icon={Cable}
              warn
              label={t("connectorsPanel.reconnect", { count: reconnect })}
              title={t("connectorsPanel.open")}
              onClick={() => settingsActions.open("connectors")}
            />
          )}
        </PanelBlock>
        )}
        {/* Right under «Среда»: who works in the session now. No block without a running one. */}
        {subagents.length > 0 && (
          <SubagentsBlock subagents={subagents} collapsed={subagentsCollapsed} onToggle={() => panelActions.toggleBlock("subagents")} />
        )}
        {session?.chapters && session.chapters.length > 0 && (
          <ChaptersBlock
            chapters={session.chapters}
            current={activeChapter}
            collapsed={chaptersCollapsed}
            onToggle={() => panelActions.toggleBlock("chapters")}
            onOpen={(c) => {
              setActiveChapter(session.id, c.n);
              requestChapterJump(session.id, c.toolCallId, c.nth, c.userAt);
            }}
          />
        )}
        {session?.context && (
          <ContextBlock
            key={session.id}
            context={session.context}
            collapsed={contextCollapsed}
            onToggle={() => panelActions.toggleBlock("context")}
            // The session menu's «Сжать контекст»: the same command, active when it is.
            canCompact={canCompact(session, connected, compactionSupported)}
            onCompact={() => void compactSession(client, session.id)}
            onCompactAt={compactAtSupported ? (percent) => client.setCompactAt(session.id, percent) : undefined}
            compactAtDisabled={!connected}
          />
        )}
        {toolGroups.length > 0 && (
          <ToolGroupsBlock groups={toolGroups} collapsed={toolGroupsCollapsed} onToggle={() => panelActions.toggleBlock("toolGroups")} />
        )}
        {/* No block before the session's first call. */}
        {toolCounts && toolCounts.total > 0 && (
          <ToolsBlock counts={toolCounts} collapsed={toolsCollapsed} onToggle={() => panelActions.toggleBlock("tools")} />
        )}
        {session && hasChanges && !chat && (
          <ChangesBlock
            session={session}
            collapsed={changesCollapsed}
            onToggle={() => panelActions.toggleBlock("changes")}
            onCommit={() => {
              panelActions.showChanges();
              void changesActions.startCommit(client, session.id);
            }}
          />
        )}
      </PanelBody>
      )}
    </RightPanel>
  );
}

/** «s_7f3a»: the worktree's own folder (`<GREMLIN_HOME>/worktrees/<repo>/<session-id>`), as on the design. */
export function worktreeName(path: string): string {
  return lastPart(path);
}

// Contract between Electron main, the preload script and the renderer (contextIsolation on).
import type { LanguageChoice } from "./language";
import type { ThemeChoice } from "./theme";

/** Where the renderer connects and with which token (`hello`, CORE-005). */
export interface DaemonConnection {
  /** `ws://127.0.0.1:<port>` */
  url: string;
  port: number;
  token: string;
  /** True when this app started the daemon and stops it on quit; false when it attached to a running one. */
  owned: boolean;
  /** The daemon's process id (settings sidebar status, CONN-039). */
  pid: number;
}

/** Codes, not text: the renderer turns them into words (SPEC 8.1). */
export type DaemonErrorCode =
  /** `bun` could not be started (not installed or not on PATH). */
  | "spawn_failed"
  /** The daemon exited before it published `daemon.json`. */
  | "exited_early"
  /** No `daemon.json` from the started daemon within the timeout. */
  | "start_timeout"
  /** `daemon.json` exists but is not a daemon record. */
  | "info_invalid"
  /** A running daemon refuses the renderer's Origin (started without it in GREMLIN_ALLOWED_ORIGINS). */
  | "origin_rejected"
  /** A running daemon did not answer the Origin check in time (asking again retries). */
  | "daemon_unreachable"
  /** The app is quitting; no daemon was started. */
  | "stopped";

/**
 * An attached daemon of an older app version (CLI-234): `waiting` while it is busy (main restarts it once idle),
 * `restarting` while it is replaced; null otherwise.
 */
export type DaemonUpgradePhase = "waiting" | "restarting" | null;

export type DaemonStatus =
  | { state: "starting" }
  | { state: "ready"; connection: DaemonConnection }
  | { state: "failed"; code: DaemonErrorCode; detail?: string };

/** What the app remembers between launches (GUI-012), in Electron userData. */
export interface UiPrefs {
  /** The session open when the window was last used. */
  lastSessionId?: string;
  /** Sidebar project order (repoRoot paths) as the user dragged it. */
  projectOrder?: string[];
  /** Sidebar projects the user collapsed (POLISH-081): repoRoot paths, `scratch:` for «Без папки». */
  collapsedProjects?: string[];
  /** Right panel (GUI-015): open or closed, its width per tab, collapsed blocks (for all sessions). */
  rightPanel?: RightPanelPrefs;
  /** Unsent composer text (GUI-019): the new session screen and each open session. */
  drafts?: DraftPrefs;
  /** «По умолчанию для новых сессий» (CONN-039): what the new session form starts with. */
  defaults?: DefaultsPrefs;
  /** «Язык» (POLISH-075): absent is `system`, the language of macOS. */
  language?: LanguageChoice;
  /** The sidebar's «Чат / Проекты» switch (POLISH-113): absent is `projects`. */
  sidebarMode?: SidebarMode;
  /** «Тема» (POLISH-116): absent is `system`, the theme of macOS. */
  theme?: ThemeChoice;
  /** «Проверять автоматически» of «Обновления» (REL-129): absent is on; only `false` is written. */
  autoUpdate?: boolean;
  /** The built-in browser (BRW-154): main writes it, the page never needs to. */
  browser?: BrowserPrefs;
  /**
   * Save only (POLISH-176): the drafts' pictures, kept in a file of their own beside the state, so a keystroke in a draft
   * does not write them again. `load` gives them back as `drafts.images`; null clears them.
   */
  draftImages?: DraftPrefs["images"] | null;
}

/** What the built-in browser remembers (BRW-154): the last address of the open tab, restored at the next start. */
export interface BrowserPrefs {
  lastUrl?: string;
}

/** What the sidebar lists (POLISH-113): chat sessions, or projects with their sessions. */
export type SidebarMode = "chat" | "projects";

/** A model of a connection. */
export interface ModelRefPrefs {
  connectionId: string;
  modelId: string;
}

export interface DefaultsPrefs {
  /** «Основная модель»; absent: the last used one. */
  model?: ModelRefPrefs;
  /** «Модель для чипов»; absent: as the session's. */
  chipModel?: ModelRefPrefs;
}

export interface DraftPrefs {
  /** The new session screen. */
  newSession?: string;
  /** Per session id; empty drafts are not kept. */
  sessions?: Record<string, string>;
  /** Pictures of the drafts (POLISH-176): the new session screen's and per session id; none kept: absent. */
  images?: { newSession?: DraftImagePrefs[]; sessions?: Record<string, DraftImagePrefs[]> };
}

/** A picture of a composer draft (POLISH-176), as the daemon will get it. */
export interface DraftImagePrefs {
  name: string;
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`. */
  mimeType: string;
  /** Base64. */
  data: string;
}

export interface RightPanelPrefs {
  open?: boolean;
  /** Width per tab id, px (DESIGN-SPEC 8: Среда 320 by default). */
  widths?: Record<string, number>;
  /** Ids of the collapsed blocks. */
  collapsed?: string[];
}

/** What the preload exposes as `window.agent`. */
export interface AgentApi {
  /** Resolves once the daemon is ready or failed to start; after a failure asking again tries again. */
  daemon(): Promise<DaemonStatus>;
  /**
   * «Перезапустить демон» (GUI-015): stops the daemon the app started and starts it again on the same
   * port and token when it can. A daemon the app attached to is left alone (its status comes back).
   */
  restartDaemon(): Promise<DaemonStatus>;
  /** «Повторить» (GUI-015): reads daemon.json again for a daemon the app attached to; starts nothing. */
  rediscoverDaemon(): Promise<DaemonStatus>;
  /** CLI-234: the phase of replacing an attached daemon of an older app version, now. */
  daemonUpgradePhase(): Promise<DaemonUpgradePhase>;
  /**
   * CLI-234: phase changes; status comes with the end of a restart (the daemon is then the app's own). Returns the
   * unsubscribe.
   */
  onDaemonUpgrade(listener: (phase: DaemonUpgradePhase, status?: DaemonStatus) => void): () => void;
  /** The system, when the page has to know: on Windows the window buttons lie over the page (WIN-245). Absent in an older preload. */
  platform?: "macos" | "windows";
  /** The user's home folder, to show paths as «~/dev». */
  homeDir: string;
  /** The app's version (`app.getVersion()`); the daemon ships with the app, so it is the daemon's too (CONN-039). */
  appVersion: string;
  /**
   * The system's preferred languages (`app.getPreferredSystemLanguages()`, POLISH-075) when the page
   * loaded (asked from main on every load, a reload included): what «Системный» stands for, the same
   * list main's notifications read.
   */
  systemLanguages: string[];
  /**
   * The «Язык» choice saved in the prefs when the page loaded (POLISH-076): the first render uses it, not
   * `system` until the prefs come.
   */
  languageChoice: LanguageChoice;
  /** Subscribes to changes of the system's languages in macOS while the app runs. Returns the unsubscribe. */
  onSystemLanguages(listener: (languages: string[]) => void): () => void;
  /** Shows a folder or file in Finder. */
  reveal(path: string): void;
  /**
   * Opens a file of a session's changes in the system's text editor (PANEL-093, `open -t`): never runs it,
   * whatever its kind. Only an absolute path to an existing regular file; anything else is ignored.
   */
  openFile(path: string): void;
  /** Opens a web result's link in the system's browser (WEB-136): only an http(s) URL (`webUrl`); anything else is ignored. */
  openUrl(url: string): void;
  /** Remembered window state. */
  prefs: {
    load(): Promise<UiPrefs>;
    /** Merges the given fields; `lastSessionId: undefined` forgets it. */
    save(patch: UiPrefs): void;
  };
  /** System «open folder» dialog (sheet on the window). Resolves to the folder, or null if cancelled. */
  pickFolder(defaultPath?: string): Promise<string | null>;
  /**
   * Subscribes to clicks on the macOS notifications about sessions (CHIP-027). Main sends them itself
   * from its own daemon connection (CHIP-029), brings the window up on a click and passes the session
   * here. Returns the unsubscribe.
   */
  onNotificationClick(listener: (sessionId: string) => void): () => void;
  /** The user's shells of the «Терминал» tab (PANEL-094): see `TerminalApi`. */
  terminal: TerminalApi;
  /** The app's own updates (REL-129): see `UpdatesApi`. */
  updates: UpdatesApi;
  /** The `gremlin` command of «Командная строка» (CLI-237); absent in an older preload. */
  cliCommand?: CliCommandApi;
  /** The HTML preview of the right panel (DES-144): see `HtmlPreviewApi`. */
  htmlPreview: HtmlPreviewApi;
  /** The built-in browser of the right panel (BRW-154): see `BrowserApi`. */
  browser: BrowserApi;
  /**
   * «Скопировать картинку» (POLISH-212): puts a chat picture on the clipboard as an image. Its bytes, base64, PNG or JPEG
   * only (the page turns other types into a PNG first); never a path.
   */
  copyImage(mimeType: string, data: string): Promise<ImageCopyResult>;
}

/**
 * What `copyImage` did (POLISH-212): `invalid` for arguments main refuses, `unreadable` when they are not a picture,
 * `too_large` for one of more pixels than main decodes.
 */
export type ImageCopyResult = { ok: true } | { ok: false; code: "invalid" | "unreadable" | "too_large" };

/** A tab of the built-in browser as main reports it (BRW-154). */
export interface BrowserTabState {
  id: string;
  /** The address the tab shows ("" for a new tab that has loaded nothing yet). */
  url: string;
  title: string;
  /** The site's icon as a `data:` URL (main fetches it: the app page loads no remote images), or null. */
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Why the last load of the page failed (Chromium's error name, `ERR_NAME_NOT_RESOLVED`), or null. */
  error: string | null;
}

export interface BrowserState {
  tabs: BrowserTabState[];
  activeId: string | null;
}

/** Where the page's area of the «Браузер» tab is in the app page, CSS px from the top-left of the window's content. */
export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The built-in browser (BRW-154): real Chromium pages in `WebContentsView`s main lays over the «Браузер» tab of the
 * right panel, one browser per app window, in a profile of its own (`persist:gremlin-browser`). The page only steers
 * it: addresses go through `webUrl` again in main, the page never reaches a browser tab's contents.
 */
export interface BrowserApi {
  /** The tabs (the first call opens one, on the last address remembered). */
  state(): Promise<BrowserState>;
  /** Every change of the tabs. Returns the unsubscribe. */
  onState(listener: (state: BrowserState) => void): () => void;
  /** «+»: a new tab, on `url` (http(s)) or empty, made the open one. */
  newTab(url?: string): void;
  /**
   * An http(s) address from the app's UI (BRW-158, a dev server's line): the web tab already on it is selected and loads
   * it again, else a new tab opens on it. Never opens the remembered address of the last run.
   */
  open?(url: string): void;
  closeTab(id: string): void;
  selectTab(id: string): void;
  /** Loads an http(s) address in the tab (the page turns a search into its SearXNG address first). */
  navigate(id: string, url: string): void;
  back(id: string): void;
  forward(id: string): void;
  reload(id: string): void;
  stop(id: string): void;
  /** «Открыть в системном браузере»: the tab's address, only http(s). */
  openExternal(id: string): void;
  /** Where the open tab's page goes, or null to hide it (another tab of the panel, a dialog over the window). */
  setBounds(bounds: BrowserBounds | null): void;
  /** «Очистить данные браузера»: cookies, storage, cache of the browser's profile. Resolves false when it failed. */
  clearData(): Promise<boolean>;
  /**
   * Runs an action of the agent on a tab of this window's browser (BRW-156) and resolves its result; never rejects
   * for a bad request or a failed action (`ok: false`). The window calls it when the daemon asks (BRW-157).
   */
  act(request: BrowserActionRequest): Promise<BrowserActionResult>;
  /**
   * The agent's session stopped (BRW-157): the action `id` (`BrowserActionRequest.id`) does not run if it still waits
   * in its tab's queue (`cancelled`). One already running goes on to its end.
   */
  cancel(id: string): void;
}

// --- Automation of the built-in browser (BRW-156, SPEC «Встроенный браузер») ---------------------------------------

/** Actions of `BrowserApi.act`. */
export const BROWSER_ACTIONS = [
  "tabs",
  "navigate",
  "read_page",
  "get_text",
  "find",
  "click",
  "type",
  "key",
  "scroll",
  "wait",
  "screenshot",
  "console",
  "network",
] as const;
export type BrowserActionName = (typeof BROWSER_ACTIONS)[number];

/** One action: its name, the tab (the open one when absent), its arguments (see SPEC for each action's). */
export interface BrowserActionRequest {
  /** The daemon's id of the request (BRW-157): `cancel` names it. */
  id?: string;
  action: BrowserActionName;
  tabId?: string;
  /** The tab's document the action must act on (BRW-164: a `doc` from `tabs`); another one there: `page_changed`. */
  doc?: string;
  args?: Record<string, unknown>;
}

/** Why an action failed: a code the tools map to their text, and a short English message for the model. */
export type BrowserActionErrorCode =
  /** The request is malformed: an unknown action, a missing or wrong argument. */
  | "bad_request"
  /** Not an http(s) address (BRW-154 rules). */
  | "bad_url"
  /** No such tab, or no tab open. */
  | "no_tab"
  /** A `ref_N` from a page before the last navigation: read the page again. */
  | "stale_ref"
  /** A `ref_N` this page never gave, or its element is gone from the page. */
  | "unknown_ref"
  /** The element has no box on the page (hidden, zero size) or the point is outside the viewport. */
  | "not_visible"
  /** `type` on an element that takes no text (a button, a disabled or read-only field). */
  | "not_editable"
  /** A password, one-time code or payment card field: the agent never types there. */
  | "sensitive_field"
  /** `click` without `submit: true` on a form's submit button (BRW-157): nothing was clicked, or the form was not sent. */
  | "needs_submit"
  /** The agent's session stopped while the action waited in its tab's queue (BRW-157): it did not run. */
  | "cancelled"
  /** The page failed to load (`message` has Chromium's error name). */
  | "navigation_failed"
  /** `wait` ran out of time, or the action took too long. */
  | "timeout"
  /** The tab closed or its page crashed while the action ran. */
  | "tab_closed"
  /** The request named a document (`doc`, BRW-164) and the tab shows another one now: nothing was done. */
  | "page_changed"
  /** Anything else from the DevTools protocol or Electron. */
  | "failed";

export type BrowserActionResult = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: BrowserActionErrorCode; message: string } };

/** Largest HTML file the preview reads (DES-144): a self-contained page with its styles and scripts fits easily. */
export const HTML_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

/** Why the preview cannot show a file: codes, the renderer writes the text (DES-144). */
export type HtmlPreviewError =
  /** Main does not know the session or its folder. */
  | "session_unknown"
  /** The path leads out of the session's working folder (`..`, another absolute path, a symlink out). */
  | "outside"
  /** Not a `.html` / `.htm` file. */
  | "not_html"
  /** No such file (yet, or any more). */
  | "missing"
  /** Larger than `HTML_PREVIEW_MAX_BYTES`. */
  | "too_large";

export type HtmlPreviewFailure = { ok: false; code: HtmlPreviewError; size?: number };
/** The file as main found it: its real path, size in bytes and modification time (ms). */
export type HtmlPreviewStat = { ok: true; path: string; size: number; mtimeMs: number } | HtmlPreviewFailure;
/**
 * A read for the frame: `url` (`gremlin-preview://<token>/`) serves a snapshot of the checked text with the preview's
 * own sandbox policy; a new read gives a new URL.
 */
export type HtmlPreviewRead = { ok: true; path: string; size: number; mtimeMs: number; url: string } | HtmlPreviewFailure;

/**
 * Files of a session's working folder for the HTML preview (DES-144). `path` is the tool's argument: absolute, or
 * relative to the session's drawings root; main resolves it in the root of the session main's own daemon connection knows
 * (`designRoot` of the daemon) and refuses anything outside it. The page never gets a `file:` URL: its sandboxed iframe
 * loads a snapshot of the checked text from `gremlin-preview://`.
 */
export interface HtmlPreviewApi {
  stat(sessionId: string, path: string): Promise<HtmlPreviewStat>;
  read(sessionId: string, path: string): Promise<HtmlPreviewRead>;
  /**
   * «Открыть в браузере»: a snapshot of the checked text, in a private temporary folder, in the system's default app for
   * HTML (never the workspace path, which could change after the check). Resolves false when it was refused.
   */
  openInBrowser(sessionId: string, path: string): Promise<boolean>;
  /**
   * «Открыть во встроенном браузере» (BRW-158): the checked file in a tab of this window's built-in browser, with the
   * preview's isolation (no network, only the file itself), read again on every reload. Resolves false when it was
   * refused or the browser could not open it.
   */
  openInAppBrowser?(sessionId: string, path: string): Promise<boolean>;
  /** «Показать в Finder». Resolves false when it was refused. */
  reveal(sessionId: string, path: string): Promise<boolean>;
  /**
   * «PNG» / «PDF» (DES-145): main reads the checked text again, renders it in a hidden window with the preview's
   * isolation, asks where to save (next to the file, same base name) and writes the image or the document. `width`:
   * the layout width of the preview's switch, CSS px (main keeps it within `HTML_EXPORT_WIDTH`).
   */
  export(sessionId: string, path: string, format: HtmlExportFormat, width: number): Promise<HtmlExportResult>;
  /**
   * A PNG of the page's viewport at `width` x `height` CSS px, for a frame of «Холст» nobody works with (CNV-169):
   * rendered in the export's hidden window (no network), kept by the file's version and the size. Absent outside the app.
   */
  snapshot?(sessionId: string, path: string, width: number, height: number, requestId?: string): Promise<HtmlSnapshotResult>;
  /**
   * The frame that asked `snapshot` with `requestId` no longer wants it (its canvas closed, it went live): a render not
   * started yet is skipped and answers `canceled` (REL-195).
   */
  cancelSnapshot?(requestId: string): void;
}

/** A frame's snapshot (CNV-169): the PNG as a `data:` URL, the file's version and the size it was rendered at. */
export type HtmlSnapshotResult =
  | { ok: true; path: string; size: number; mtimeMs: number; width: number; height: number; dataUrl: string }
  | HtmlPreviewFailure
  | { ok: false; code: "render_failed"; size?: number }
  /** The frame no longer wanted it (`cancelSnapshot`): nothing was rendered. */
  | { ok: false; code: "canceled"; size?: number };

/** What «PNG» / «PDF» of the preview make (DES-145). */
export type HtmlExportFormat = "png" | "pdf";
/** Layout widths main accepts for an export, CSS px; anything else falls back to `default`. */
export const HTML_EXPORT_WIDTH = { min: 320, max: 3840, default: 1280 } as const;
/** Why an export did not save a file: codes, the renderer writes the text (DES-145). */
export type HtmlExportError =
  | HtmlPreviewError
  /** The user closed the save dialog: nothing to say. */
  | "canceled"
  /** Another export is still under way. */
  | "busy"
  /** The hidden window could not load or render the page (or took too long). */
  | "render_failed"
  /** The file could not be written where the user chose. */
  | "write_failed";
export type HtmlExportResult = { ok: true; path: string } | { ok: false; code: HtmlExportError; size?: number };

/** Why there is no update to install: codes, the renderer writes the text (REL-129). */
export type UpdateErrorCode =
  /** The release list or a file of the release could not be fetched (no network, a server error). */
  | "network"
  /** GitHub's API limit for this address is used up. */
  | "rate_limited"
  /** A newer release has no archive for this Mac (`code-gremlin-X.Y.Z-mac-arm64.zip`). */
  | "no_archive"
  /** The release has no `SHA256SUMS`, or it does not list the archive. */
  | "no_checksums"
  /** The downloaded archive does not match its SHA-256 in `SHA256SUMS`. */
  | "checksum_mismatch"
  /** The archive does not unpack to one `Code Gremlin.app` of this app. */
  | "bad_archive"
  /** The app in the archive has another version than its release. */
  | "version_mismatch"
  /** The app runs from a disk image (`.dmg`): it cannot be replaced there. */
  | "dmg"
  /** macOS runs the app from a read-only copy (App Translocation): it was opened where it was downloaded. */
  | "translocated"
  /** The app's folder cannot be written by this user. */
  | "not_writable"
  /** A local file error while downloading or unpacking (a full disk, no rights to the cache). */
  | "storage"
  /** Replacing the app failed; the old version stays as it was. */
  | "install_failed"
  /** Windows: the new version cannot be started here (the system or an antivirus blocks it); it was not installed. */
  | "blocked"
  /** Windows: the new version was installed and did not work; the old one is back. */
  | "not_started"
  /** Windows: another program holds the app's folder; the old version stays. */
  | "in_use"
  /** Windows: the app's folder or the one for its updates holds files of somebody else's; nothing was changed. */
  | "foreign_files";

/**
 * The updater's state (REL-129). `disabled`: a dev run; nothing is checked. `idle`: nothing to do;
 * `latest` is the newest release seen at the last check (`checkedAt`, ms).
 */
export type UpdateState =
  | { state: "disabled" }
  | { state: "idle"; checkedAt?: number; latest?: string }
  | { state: "checking" }
  | { state: "downloading"; version: string; received: number; total: number }
  | { state: "ready"; version: string }
  | { state: "installing"; version: string }
  | { state: "error"; code: UpdateErrorCode; detail?: string; version?: string };

export type UpdateInstallResult = { ok: true } | { ok: false; code: UpdateErrorCode; detail?: string };

/**
 * The `gremlin` command of «Командная строка» (CLI-237): a shell wrapper in `~/.local/bin` that runs the packaged
 * daemon's CLI. `disabled`: a dev run (`dev`), or the app runs from a disk image or a translocated copy
 * (`transient`), whose path is gone later. On Windows (WIN-249) the command is `bin\gremlin.exe` of the app's folder, and
 * installing it puts that folder into the user's PATH. `foreign`: a `gremlin` there is not ours, the app leaves it alone.
 * `onPath`: whether `binDir` is on the PATH of the user's shell, null when the shell could not tell.
 */
export type CliCommandState =
  | { state: "disabled"; reason: "dev" | "transient" }
  | { state: "absent" | "foreign"; path: string; binDir: string; onPath: boolean | null; pathLine: string }
  | {
      state: "installed";
      path: string;
      binDir: string;
      onPath: boolean | null;
      pathLine: string;
      /** The app version the wrapper was written by, and the bundle it runs. */
      version: string;
      appPath: string;
      /** Written by this very app (bundle and version). */
      current: boolean;
    };

export type CliCommandErrorCode = "dev" | "transient" | "foreign" | "write_failed" | "remove_failed";
export type CliCommandResult = { ok: true } | { ok: false; code: CliCommandErrorCode; detail?: string };

/** «Командная строка» (CLI-237): see `CliCommandState`. */
export interface CliCommandApi {
  state(): Promise<CliCommandState>;
  install(): Promise<CliCommandResult>;
  remove(): Promise<CliCommandResult>;
}

/**
 * The app's updates (REL-129): main checks the releases of the public repository, downloads and checks
 * the archive of a newer version in the background; `install` replaces the app and restarts it.
 */
export interface UpdatesApi {
  state(): Promise<UpdateState>;
  /** «Проверить обновления»: checks now; a failure shows as `error`, not silently as on a timer. */
  check(): Promise<UpdateState>;
  /**
   * Installs the downloaded update `version` (the one the badge or the settings showed) and restarts the app;
   * resolves only when it could not, also when another version was downloaded meanwhile.
   */
  install(version: string): Promise<UpdateInstallResult>;
  /** Every change of the state. Returns the unsubscribe. */
  onState(listener: (state: UpdateState) => void): () => void;
}

/** Why a shell did not open: codes, the renderer writes the text. */
export type TerminalErrorCode =
  /** Main does not know the session (no daemon connection yet, or it was deleted). */
  | "session_unknown"
  /** The session's folder is not there. */
  | "folder_missing"
  /** The shell did not start. */
  | "spawn_failed";

export type TerminalOpenResult =
  /** `gitMissing`: Windows without Git for Windows, so the shell is PowerShell and the agent cannot run commands (WIN-247). */
  | { ok: true; id: string; shell: string; folder: string; gitMissing?: true }
  | { ok: false; code: TerminalErrorCode; detail?: string };

/** Where Git for Windows is downloaded: the daemon's `GIT_FOR_WINDOWS_URL` (WIN-247), which its message names too. */
export const GIT_DOWNLOAD_URL = "https://git-scm.com/downloads/win";

/** Bounds main keeps a page to: the size of a terminal and of one input chunk. */
export const TERMINAL_LIMITS = { cols: 1000, rows: 500, input: 1 << 20 } as const;

/**
 * The user's own shells (PANEL-094, DESIGN-SPEC 8.3): `$SHELL` as a login shell in a session's folder, a pty
 * in main. Only the window that opened a shell sees it; the agent never does.
 */
export interface TerminalApi {
  /** Opens a shell in the session's folder (main looks it up from the daemon). */
  open(sessionId: string, cols: number, rows: number): Promise<TerminalOpenResult>;
  write(id: string, data: string): void;
  /** The screen has taken in `count` characters of the shell's output: main pauses a shell that runs ahead. */
  ack(id: string, count: number): void;
  resize(id: string, cols: number, rows: number): void;
  /** Ends the shell (SIGHUP); its exit event follows. */
  close(id: string): void;
  /** Ends every shell of a session, also one whose tab was just closed, and waits until they are gone (3 s at most). */
  closeSession(sessionId: string): Promise<void>;
  /** Output of every shell of this window. Returns the unsubscribe. */
  onData(listener: (id: string, data: string) => void): () => void;
  /** A shell exited (the user typed `exit`, or it was closed). Returns the unsubscribe. */
  onExit(listener: (id: string, exitCode: number) => void): () => void;
}

/** What a session notification shows (main's text, src/shared/sessionNotify.ts). */
export interface SessionNotification {
  sessionId: string;
  title: string;
  body: string;
}

export const IPC = {
  daemonStatus: "daemon:status",
  daemonRestart: "daemon:restart",
  daemonRediscover: "daemon:rediscover",
  daemonUpgradePhase: "daemon:upgrade-phase",
  daemonUpgradeChanged: "daemon:upgrade-changed",
  reveal: "shell:reveal",
  openFile: "shell:openFile",
  openUrl: "shell:openUrl",
  copyImage: "clipboard:copyImage",
  prefsLoad: "prefs:load",
  prefsSave: "prefs:save",
  pickFolder: "folders:pick",
  notificationClick: "notifications:click",
  systemLanguages: "system:languages",
  /** Sync: `{ system, choice }`, the system's languages and the saved «Язык» choice (POLISH-075, POLISH-076). */
  languageGet: "language:get",
  terminalOpen: "terminal:open",
  terminalWrite: "terminal:write",
  /** The screen took in that many characters of a shell's output (flow control). */
  terminalAck: "terminal:ack",
  terminalResize: "terminal:resize",
  terminalClose: "terminal:close",
  terminalCloseSession: "terminal:closeSession",
  /** Main to the window that owns the shell: `(id, data)` and `(id, exitCode)`. */
  terminalData: "terminal:data",
  terminalExit: "terminal:exit",
  updateState: "update:state",
  updateCheck: "update:check",
  updateInstall: "update:install",
  /** Main to the windows: the new `UpdateState`. */
  updateChanged: "update:changed",
  /** «Командная строка» (CLI-237): the `gremlin` command's state, install, remove. */
  cliState: "cli:state",
  cliInstall: "cli:install",
  cliRemove: "cli:remove",
  /** The HTML preview (DES-144): `(sessionId, path)` each. */
  htmlStat: "html:stat",
  htmlRead: "html:read",
  htmlOpen: "html:open",
  /** «Открыть во встроенном браузере» (BRW-158). */
  htmlOpenInApp: "html:openInApp",
  htmlReveal: "html:reveal",
  /** «PNG» / «PDF» of the preview (DES-145): `(sessionId, path, format, width)`. */
  htmlExport: "html:export",
  /** A frame's snapshot on «Холст» (CNV-169): `(sessionId, path, width, height, requestId?)`. */
  htmlSnapshot: "html:snapshot",
  /** `(requestId: string)`: a frame's snapshot nobody waits for any more (REL-195). */
  htmlSnapshotCancel: "html:snapshotCancel",
  /** The built-in browser (BRW-154): the state (invoke), its changes (main to the window), a command, the page's area. */
  browserState: "browser:state",
  browserChanged: "browser:changed",
  /** `(command, ...args)`: one of `BROWSER_COMMANDS`. */
  browserCommand: "browser:command",
  browserBounds: "browser:bounds",
  browserClear: "browser:clear",
  /** An action of the agent on a browser tab (BRW-156): `(request: BrowserActionRequest)` to `BrowserActionResult`. */
  browserAction: "browser:action",
  /** `(id: string)`: an action of the agent that must not run any more (BRW-157). */
  browserCancel: "browser:cancel",
} as const;

/** Commands of `IPC.browserCommand`: `(command, tabId | url?, url?)`. */
export const BROWSER_COMMANDS = ["new", "close", "select", "navigate", "back", "forward", "reload", "stop", "external", "open"] as const;
export type BrowserCommand = (typeof BROWSER_COMMANDS)[number];

/**
 * Height of the window buttons on Windows, CSS px (src/main/platform.ts). The strip the page leaves for them is 1 more
 * (`--titlebar-h`, styles/tokens.css), so they do not lie on the edge of the card under it.
 */
export const WINDOWS_TITLEBAR_HEIGHT = 32;

/** Command-line switch that hands the home folder to the sandboxed preload. */
export const HOME_DIR_ARG = "--agent-home-dir=";
/** Command-line switch that hands the app version to the sandboxed preload. */
export const APP_VERSION_ARG = "--agent-app-version=";

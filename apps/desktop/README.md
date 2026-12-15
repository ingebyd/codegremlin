# Code Gremlin desktop (`@code-gremlin/desktop`)

Electron + React app of Code Gremlin: the window over the daemon (`packages/daemon`), talking to it
through `@code-gremlin/client`.

```
pnpm --filter @code-gremlin/desktop dev        # Vite dev server + Electron, starts its own daemon
pnpm --filter @code-gremlin/desktop build      # out/
pnpm --filter @code-gremlin/desktop start      # run the build
pnpm --filter @code-gremlin/desktop test       # vitest: renderer, main, the no-UI-strings check
pnpm --filter @code-gremlin/desktop typecheck  # also part of `pnpm -r typecheck`
pnpm --filter @code-gremlin/desktop visual     # build, capture the stand, compare with the design previews (see Visual check)
pnpm --filter @code-gremlin/desktop package    # unsigned Code Gremlin.app (Apple Silicon only) with the compiled daemon, zip and dmg in dist/
pnpm --filter @code-gremlin/desktop package:win # unpacked Windows x64 folder in dist/win/win-unpacked, made on the Mac (WIN-245)
```

## Layout of the code

```
src/main/           Electron main: window (window.ts), daemon start/attach/stop (daemon.ts), what differs on Windows (platform.ts)
src/preload/        window.agent (contextIsolation on, nodeIntegration off, sandbox)
src/shared/api.ts   main <-> preload <-> renderer contract (DaemonStatus, codes not text)
src/renderer/src/
  styles/           tokens.css (the design's variables), stroke.css, fonts.css, global.css
  ui/               design-system primitives (Button, IconButton, Keycap, StatusSign, BranchPill,
                    Menu, Tooltip, Dialog, TextField, Toggle, Icon)
  shell/            window frame: AppShell (3 columns), Card, traffic-light slot
  features/         one folder per part of the window, one owner task each (below)
  app/              App (routing app / stand), MainWindow (wires features), shortcuts
  i18n/             i18next setup, ru.ts / en.ts dictionaries, Intl formatters
  stand/            gallery and visual-check screens (fixtures, Russian like the design)
checks/             repository checks run by vitest (no UI strings in components)
scripts/visual/     the visual check (capture.mjs in Electron, run.mjs compares)
```

### Slots for the feature tasks

`MainWindow` composes `AppShell` from feature components; each task works in its own folder and
adds its own i18n group and stand screens. Feature components take data through props (so the
stand can render them with fixtures) and a thin container connects them to the client (GUI-010).

| Slot | Where | Owner |
|---|---|---|
| Sidebar: title bar, «Новая сессия», tree, footer | `features/sidebar/Sidebar.tsx` (`tree`, `footerExtra`, `overlay` props) | GUI-012 (tree, menu, rename, delete, collapse) |
| Chat header row content | `ChatCard` `header` prop (`ChatTitle` is there) | GUI-012 (`features/chat-header/`) |
| Banner under the header | `ChatCard` `banner` prop: `ConnectedDaemonBanner` | GUI-015 (`features/connection/`) |
| Transcript | `ChatCard` `transcript` prop: `<Transcript sessionId={id} />` | GUI-013 (`features/transcript/`) |
| Composer | `ChatCard` `composer` prop | GUI-014 (`features/composer/`) |
| Right panel | `AppShell` `rightPanel` / `rightPanelWidth` props: `ConnectedRightPanel` | GUI-015 (`features/right-panel/`) |

### App root and the open session (GUI-012)

`app/AppRoot.tsx` asks the preload for the daemon and wraps `ConnectedMainWindow` in the client's
`DaemonProvider`; until the daemon is ready the window is the plain `MainWindow` shell.
`ConnectedMainWindow` (`app/MainWindow.tsx`) composes the connected sidebar, the chat header, the
floating sidebar of the collapsed window and the session popovers; the transcript and composer go
into its `ChatCard` slots.

Which session the window shows is shared state in `app/openSession.ts` (zustand):
`useOpenSessionId()` reads it, `openSession(id)` changes it, `null` is the new session state.
The root follows it with `client.open(id)` / `client.closeSession()`, so `useTranscript()` is the open
session's transcript. Sidebar UI state (collapsed, floating, renaming, menu, delete dialog) is in
`features/sidebar/sidebarStore.ts`. Popovers are placed in `WindowLayer` coordinates, so they land in
the same place in the app and in the stand.

Preload additions: `window.agent.homeDir` (paths as «~/dev»), `reveal(path)` («Показать в Finder»).

### Sidebar motion and the traffic lights (GUI-017)

The native traffic lights never move: `TRAFFIC_LIGHTS` in `src/main/platform.ts` is their only place,
{19, 22}: screen 1's place moved 2 right and 2 down by the user's decision (GUI-015), so their line is
y 30 of the window. The sidebar title bar is 36 tall (4 more, taken from the gap under it) and the
collapsed chat header 44, both centered on that line. Rows that hold them (sidebar title bar, collapsed chat
header, floating sidebar) leave an empty `TrafficLights` room under that point; the stand draws the
lights there with `WindowLights` (in `AppShell`). With the sidebar collapsed the chat header is 44
tall (`--chat-header-collapsed-h`), on the lights' line, and the floating sidebar has the docked
geometry (Decisions 2026-11-20).

The motion follows the user's reference recording: collapsing keeps the sidebar mounted, `AppShell`
folds its column (`sidebarCollapsed`) so the chat card slides over it while its content fades out,
and the chat header unfolds its lead and goes to 40; expanding is the reverse. All are CSS
transitions (`--dur-sidebar-collapse` 250 ms, `--dur-sidebar-expand` 300 ms, `--ease-sidebar` in
tokens.css; zero under «Reduce motion»). The floating sidebar is mounted while the window is
collapsed and fades in and out in place (`--dur-overlay`); the left edge and the «sidebar» icon of the
collapsed header float it out (the icon once the layout has settled, as in the recording); pinned,
it fades out over the docked sidebar unfolding under it. Whatever is placed from a moving element waits for the transitions
(`whenLayoutSettles` in `shell/motion.ts`, used by the header «…» menu).

### Lost daemon, model server, right panel (GUI-015)

- `app/daemonStatus.ts` (zustand) holds what main says about the daemon; `restartDaemon()` asks main
  (`window.agent.restartDaemon`, IPC `daemon:restart`) to restart the daemon it started, on the same
  port and token when the port is free (the client then just reconnects), else a new port and token
  (the root makes a new client). A daemon the app attached to is never restarted.
- `features/connection`: `LinkWatcher` turns the client's connection into `useLinkLost()` (lost from
  the first failure to the next `connected`); `ConnectedDaemonBanner` is the strip of screen 16 in the
  `ChatCard` `banner` slot (address, «повтор через N с» from `reconnecting.nextAttemptAt`,
  «Повторить» = `reconnectNow`, «Перезапустить демон» only for an owned daemon). While lost the
  sidebar tree (0.45), the transcript (0.6), the right panel (0.45) and the composer (0.5) are dimmed
  and the sidebar footer shows «демон не отвечает». A daemon that failed to start shows the strip with
  its code in the shell window; «Повторить» asks main again.
- `llm_unreachable` turn errors are the block of screen 15 (`TurnError` → `ModelDownError`): «<connection>
  не отвечает», the system error and address from the daemon's detail when it names one (else the code),
  GUI-013's text; «Повторить» only on the block that ends the transcript (no «Сменить модель» or
  «Подключения» in M2, Decisions), given
  by the connected `Transcript` through `ModelDownContext`.
- `features/right-panel`: `RightPanel` (card, tabs, resize handle), `PanelBlock`, `EnvRow`;
  `connected.tsx` fills «Среда» from the open session; `panelStore.ts` keeps open / width per tab /
  collapsed blocks in `UiPrefs.rightPanel` (userData). Width: 320 by default, from 280 to min(half the window, what leaves the chat card 520 next to the sidebar and the 8 px window gaps); at the smallest window with the sidebar open 280 wins and the card is 496.

### Chips in the transcript, the «Чип» tab, delete dialogs (CHIP-026)

- `features/transcript/model.ts` turns chip messages into items: consecutive `start_task` calls are one
  `chips` item (the chip id comes from the call's result text, the title from its arguments; a failed
  call stays a tool row); user messages with `origin` become `brief` (`parent`), `taskReport`, `resumed`;
  in a chip (`{ chip: true }`) a stopped turn ends with `chipStopped` and the calls the stop cut are
  `interrupted`; `withParentNote` adds «Итог хода уйдёт в «родитель»» while a chip's turn is under way.
  CHIP-030: `chipStopped` carries the reply's `stop`, and the divider says who stopped it («остановлен
  вами · время · родитель уведомлён» only for `user`; `restart` «остановлен при перезапуске», `delete`
  «остановлен при удалении», unknown «остановлен · время»); `withChipStop` adds the divider from the
  session's `stop` when the last turn has no stopped reply (stopped in the queue, a daemon crash).
- `features/chips`: `ChipsTable` (rows follow the chips' sessions, so the table updates in place; the
  progress column shows the chip's recap: the daemon has no progress), `TranscriptParts` (brief card,
  notes, dividers, chip reports), `ChipTab` (8.4: merge with its hint and conflict list, stop / continue,
  «Удалить чип…»), `ConnectedDeleteDialog` (`branchStatus` of a chip, or `branchStatusWithChips` of a
  session with chips, CHIP-030: one check of the whole set, so a commit only the session and a chip
  share is warned about; `removeWorktree` / `removeBranch` / `withChips`). A deleted chip's report
  (`status: "deleted"`) is a report row «Чип «X» удалён» with its last result. `context.tsx` gives these parts the
  sessions, the open id, `openSession` and the clock (`ChipDataContext`; the stand fixes the clock).
- The right panel shows the «Чип» tab instead of «Среда» for an open chip (width kept per tab).
- The delete dialog of the sidebar (`SessionPopovers`) is `ConnectedDeleteDialog`; the view stays
  `features/sidebar/DeleteSessionDialog.tsx` (session or chip, options, design tops 250 / 270).

### Mode and model under the composer (GUI-031)

- Deviation from the mockup by the user's decision (2026-11-24): the composer box holds the
  text and the send button only (`ComposerFrame` with `send`: one row, button at the bottom right,
  48 tall for one line; the hidden «+» goes before the text through `leading`). `ComposerBar` under the
  box (gap 8, 28 tall, padding 0 6) has the permission mode left and the model right; on screen 20
  «Выбрать папку» follows the mode in the same row. `ComposerColumn` stacks the box and the row and
  anchors the model list (`overlay`): it opens 13 above the box, its right edge on the model button's,
  and shrinks to the column in a narrow chat. Error lines come after the column. Screen 4 keeps its
  `controls` row («⌘↵ Начать»): mode and model are form fields there.
- Stand screens with a composer leave it out of the comparison (`only` / `ignore`); the rest is still
  compared. The new column is 84 tall where the preview's box is 85, so the stand's `ComposerLift`
  adds that pixel under it: the queue bar and the bottom-anchored transcript stay where the previews
  have them. Screen 20 also leaves out the model list and the empty chat's line (they move with the
  shorter composer).

### Settings (CONN-039)

- `features/settings/settingsStore.ts`: whether the settings are open and the section (zustand); ⌘, and
  «Настройки» in the sidebar open them, esc and «Назад к сессиям» close them (not while a dialog or menu
  is open). While open, `ConnectedMainWindow` renders `AppShell` with `ConnectedSettingsSidebar` (the menu
  of screen 5 in the tree's place, the daemon «демон version · pid» from `DaemonConnection.pid` and
  `window.agent.appVersion`) and one `SettingsCard`; no right panel, the sidebar stays docked (⌘B waits).
- `SettingsRows.tsx`: `SettingsPage` (title, subtitle, `actions` on the right), `SettingsBlock`, `SettingsRow`
  (label 200 left, value and hint right), `ModelValue`, `TextValue`, `SettingsInput`, `SettingsLink`,
  `SettingsError`; `Dropdown.tsx`: a value with a chevron and a `Menu`.
- `connections/`: `ConnectionsView` (servers: connections, found servers without one with «Добавить»,
  installed servers that are off; the model table Модель | Контекст | Статус | Картинки | Роль, size and
  quantization muted after the id, «Загрузить» / «Выгрузить» where `canLoad`; footer with «Обновить
  список», «Профиль модели», «Настроить» and the run limit), `ConnectionForm` (type, name, URL, key,
  format, «Проверить связь»; a saved key is only «ключ задан» with «Заменить» / «Удалить»), `connected.tsx`
  (client calls, errors under their server, the remove dialog with `connection_in_use`).
- `defaults/`: «По умолчанию для новых сессий». The main model and the chips' model are window prefs
  (`UiPrefs.defaults`, the orchestrator's decision: no daemon command); the new session form starts with
  them when they are on the default connection. The permission mode is the daemon's
  (`setDefaultPermissionMode`).
- `sections.tsx`: «Общие» and «Уведомления», read-only rows (no switches yet).
- Stand: `settings-5` (screen 5, in the visual check), `settings-general`, `settings-notifications`,
  `settings-profiles`, `settings-profiles-cloud`, `settings-auto-rules` (CONN-040, not in the mockup).

### Model profiles, Auto rules, the model menu by connection (CONN-040)

- `composer/catalog.ts`: `buildCatalog` / `useModelCatalog` turn the connections, their scans
  (`connectionModels`) and the server search (`discovery`) into the model menu's groups (a connection with
  its chat models, a server that is off with its hint, a cloud connection without a key, then servers found
  without a connection and installed servers that are off) and `find({connectionId, modelId})`. A daemon
  from before M4 gives one group from `models`. The new session (screen 20 and screen 4) picks a model of
  any connection and `create` names its `connectionId` (and `chipConnectionId`); the defaults of the
  settings work on any connection; the composer and the right panel name the session's own connection.
  «Найти серверы снова» runs `findServers` and scans every local connection; «Добавить подключение» opens
  the settings on «Подключения».
- `settings/profiles/`: the connection and model, the profile's fields with their defaults (an empty number
  field is the default, its placeholder), «Сбросить» per field and «Сбросить профиль», compat flags of the
  format in effect, `cacheRetention` only on a cloud connection; a refused field says why under it.
  «Профиль модели» of a connection opens its main default model, else its chips', loaded or first model
  (`settingsActions.openProfile`).
- `settings/autoRules/`: the default mode with a link to «Подключения / По умолчанию», Auto's allowlist and
  denylist (add, remove), the projects' «Всегда» rules (remove); all live from `permissionRules`.
- Stand `first-launch-20-menu`: the list of screen 20 from `buildCatalog`, moved back to the preview's place
  (GUI-031 moved it with the composer), only its box compared.

### Context compaction in the transcript (COMPACT-059)

- No mockup: built from the transcript's parts. `features/compaction/`:
  `CompactionStrip` is the chips' divider with the reasoning block's chevron, «Контекст сжат: было 27.9k, стало
  6.3k, пересказ», in the place of the daemon's `compaction` message (live and in the snapshot); expanded it shows
  the trigger, time and window, how many messages were retold and how many the model gets as they are, and the
  summary in the dimmed quote. `fallback` (a method that did not help, with its reason code) waits for Jev
  (COMPACT-058): the protocol has no field for it yet.
- `CompactionRunning`: the same divider with the running ring and its seconds while `SessionMeta.compacting` is
  set, at the end of the transcript. `CompactionFailed`: the session's last failed compaction, after the messages
  written before it; texts by code (`compaction_failed` by `params.reason`, `nothing_to_compact`, `aborted`,
  `save_failed`, no connection, a deleted session), red for a failure of the method, muted for the rest. It comes
  from the client's `compaction.failed` (dropped at the next `compactionStart`) or, for a `compact` refused before
  a compaction started, from `actions.ts` (dropped at the next try). `context_overflow` is a turn error text.
- «Сжать контекст» in the session menu (row «…», right click, header «…») sends `compact`; inactive while the
  session compacts or the daemon is not connected.
- Stand `compaction` (no preview).

## From the mockup to CSS

The window is drawn after a mockup made in Pencil (the design file and its previews are not part of
this repository).

- Take numbers from the mockup (sizes, paddings, gaps, radii, fills), not from the previews. Colors
  only through the tokens in `styles/tokens.css`.
- **Strokes**: the mockup centers a stroke on the box edge and does not grow the box. Never use a
  CSS `border` for a design stroke: put `data-stroke="line" | "line-strong" | "accent"` on the
  element and `--stroke-r: <its radius>` in its CSS (`styles/stroke.css`); one side only with
  `data-edge="top" | "bottom" | "left"`. Another color: any `data-stroke` value plus `--stroke-c`. Then keep the design's width, height, padding and gap as they are.
- **Shadows** of stroked elements go in `--stroke-shadow`, not `box-shadow`: the design casts them
  from the outer edge of the stroke.
- States the mockup does not draw were decided by the user (2026-11-20): switch on, button hover, keyboard focus ring, disabled. Tokens `--focus-ring`,
  `--accent-hover`, `--disabled-opacity`; the gallery (`#/stand/primitives`) shows them in groups
  marked «НЕТ В МАКЕТЕ».
- Text without `lineHeight` in the mockup gets `line-height: normal`; with one, the same ratio.
- Weights 400 and 500 only. Key hints come from `app/shortcuts.ts`, all other text from i18n. The
sidebar shows no key hints for «Новая сессия» and «Настройки» (the user's decision, GUI-015).

## i18n

`t("group.key")` for every string a user reads or hears, including `aria-label` and `title`.
Plurals: `_one`, `_few`, `_many`, `_other` in ru.ts, `_one`, `_other` in en.ts. Numbers and dates:
`useFormat()` (`i18n/format.ts`). `checks/no-ui-strings.test.ts` fails on JSX text, literal
children and literal text attributes in any `.tsx` outside `stand/`.

## Visual check

The stand renders a screen at `#/stand/<id>` inside a simulated 1440x900 window (radius 12, stroke,
drawn traffic lights) shifted by half a pixel, which is exactly how the mockup exports its previews
(1441x901). The previews are not in this repository: `scripts/visual/run.mjs` reads them from the
folder it names and fails without them. `pnpm visual` captures every stand screen that names a preview, in both themes, at scale
1, and writes `visual-out/<theme>-<screen>/{design,app,diff}.png` plus `visual-out/report.json`.

To add a screen to the check, add one entry to `src/renderer/src/stand/screens/index.ts`:

```tsx
export const sidebarTree: StandScreen = {
  id: "sidebar-1",
  title: "Сайдбар: дерево (экран 1)",
  task: "GUI-012",
  preview: "1-expanded",            // previews {dark,light}-1-expanded.png
  ignore: [[281, 9, 1151, 883]],    // optional: areas of other tasks, preview pixels x, y, w, h
  // only: [[...]],                  // optional: compare only these areas
  render: () => <MyFixtureScreen />, // window content, 1440x900
};
```

`pnpm visual -- sidebar-1` runs only that screen. A preview taller than the window (the board of
screen 6, 1441x2915) is compared through a 1441x901 part: `previewOrigin: [0, 1000]` takes the part
from preview y 1000, and the screen renders that part of the board. `Patch` and `previewRect` (stand/Patch.tsx) place a
single element at its mockup coordinates and compute its preview rectangle.

The comparison threshold is strict (0.005: a 2-level difference counts), so a wrong surface token
always shows. What stays different by nature (not to be fixed): glyph rasterization; Chromium
rounds the text baseline to whole pixels (up to 1px vertically); the mockup measures text 0-2%
wider than Chromium, so boxes sized by their text can be 1-3px narrower; the mockup rounds the
height of a text block up to whole pixels (a 2-line 13.5/1.45 paragraph is 40, not 39.15), so
content-sized blocks of wrapped text can end 1px higher; anti-aliased edges of circles and shadows
differ by a few levels; icons drawn by a different lucide version (git-branch); the side edges of
the simulated window frame differ by 2 levels (stand only, the app gets the native frame).

## Daemon

Main attaches to a live daemon from `GREMLIN_HOME/daemon.json`, otherwise starts one (`daemonLaunch` in
`src/main/daemon.ts`): in dev `bun packages/daemon/src/index.ts`, in the packaged app the daemon
compiled into one executable (`pnpm --filter @code-gremlin/daemon compile`) from
`Contents/Resources/daemon/code-gremlin-daemon`. The daemon gets `GREMLIN_TOKEN` (random), `GREMLIN_PORT`
(free port) and `GREMLIN_ALLOWED_ORIGINS` (`http://localhost:5173` in dev, `file://` in the build: that
is the Origin a file page sends); main waits for daemon.json with its pid and stops the daemon on quit. `GREMLIN_BUN` overrides the
`bun` command in dev. The renderer gets the address with `await window.agent.daemon()`.

## Name, icon, userData

The app is called Code Gremlin (`productName`, `appId` `dev.codegremlin.app`); its userData is
`~/Library/Application Support/Code Gremlin`. On start main moves `ui-state.json` there from the
userData of the app before the rename (`~/Library/Application Support/desktop`) when the new folder has
none. The app has one icon, the gremlin with a laptop: `src/main/assets/code-gremlin-icon.png` (1024 px) is
the source. `pnpm icon` (`scripts/make-icon.sh`) makes the bundle icon `build/icon.icns`
(`electron-builder.yml`) from it with `sips` and `iconutil` and refreshes the copies in `design/assets/`;
`checks/app-icon.test.ts` fails when they differ. In dev main sets the Dock icon from the PNG, and the
menu bar still says Electron (it comes from Electron's own bundle). macOS caches icons: after the icon
changes an installed copy may show the old one until the cache is refreshed (`killall Dock Finder`).

## Packaging

`pnpm package` compiles the daemon for arm64, builds main and the renderer and runs electron-builder:
an unsigned `Code Gremlin.app` for Apple Silicon only, and `code-gremlin-<version>-mac-arm64.zip` and
`.dmg` in `dist/` (the version from `package.json`). The app carries the compiled daemon and node-pty
(its JS and the darwin-arm64 prebuild, unpacked from the asar). `scripts/after-pack.cjs` fails the build
when a Mach-O in the app is not arm64 only, or when the daemon, its signature or node-pty's
`spawn-helper` is missing or broken.

Traffic lights: `trafficLightPosition` in `src/main/platform.ts` is derived from AppKit's button
geometry; GUI-015 checked `getWindowButtonPosition()` of the running app ({19, 22}) expanded,
collapsed and with the floating sidebar.

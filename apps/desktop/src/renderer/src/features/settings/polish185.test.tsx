// POLISH-185: a connector's actions sit in its row after the state, never on a line of their own: «Отключить» (and
// «Заменить токен») as icons with a tooltip, «Войти токеном» and «Открыть раздел MCP» as compact buttons.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ConnectorInfo, McpServerInfo, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { resetConnectionsUi } from "./connections/connected";
import { resetConnectorsUi } from "./connectors/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { resetMcpUi } from "./mcp/connected";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { settingsActions, useSettingsStore } from "./settingsStore";

const CWD = "/Users/me/dev/Code-Gremlin";

const GITHUB: ConnectorInfo = {
  id: "github",
  name: "GitHub",
  url: "https://api.githubcopilot.com/mcp/",
  docs: "https://docs.github.com/mcp",
  tokenDocs: "https://github.com/settings/personal-access-tokens",
  auth: "token",
  oauth: { available: false, code: "oauth_unavailable", reason: "no_dynamic_registration" },
  status: "not_connected",
  hasToken: false,
};
const LINEAR: ConnectorInfo = {
  id: "linear",
  name: "Linear",
  url: "https://mcp.linear.app/mcp",
  docs: "https://linear.app/docs/mcp",
  tokenDocs: "https://linear.app/settings/account/security",
  auth: "oauth",
  oauth: { available: true },
  status: "not_connected",
  hasToken: false,
};

/** The global MCP server a connector made. */
const server = (id: string, over: Partial<McpServerInfo> = {}): McpServerInfo => ({
  name: id,
  scope: "global",
  transport: "http",
  url: id === "github" ? GITHUB.url : LINEAR.url,
  headers: {},
  secretHeaders: [],
  connector: id,
  state: { status: "ready", toolCount: 3 },
  ...over,
});

let open: ReturnType<typeof vi.fn>;
beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  defaultsActions.load(undefined);
  resetConnectionsUi();
  resetMcpUi();
  resetConnectorsUi();
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
  open = vi.fn();
  window.open = open as unknown as typeof window.open;
});
afterEach(cleanup);

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}
const globals = (d: FakeDaemon, servers: McpServerInfo[]) => d.push({ t: "mcpServers", servers } as ServerMessage);

/** The window with the connectors the daemon has; `section` opens the settings there. */
async function mount({ connectors = [GITHUB, LINEAR], servers = [], lang = "ru" }: { connectors?: ConnectorInfo[]; servers?: McpServerInfo[]; lang?: "ru" | "en" } = {}) {
  const d = new FakeDaemon({ sessions: [session()] });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await globals(d, servers);
  await answer(d, "connectors.list", { t: "connectors", connectors });
  act(() => settingsActions.open("connectors"));
  await settle();
  return d;
}

const card = (name: string) => screen.getByRole("listitem", { name });
/** The row of a card: the element that holds the connector's name. */
const row = (name: string) => within(card(name)).getByText(name, { selector: "span" }).parentElement!;
/** Every button of a card is in its row (the token field and «Доступ» aside). */
const allInRow = (name: string) => within(card(name)).getAllByRole("button").every((b) => row(name).contains(b));

const CONNECTED: ConnectorInfo[] = [
  { ...GITHUB, status: "connected", signedInWith: "token", hasToken: true, toolCount: 46 },
  { ...LINEAR, status: "connected", signedInWith: "oauth", toolCount: 84 },
];
const SERVERS = [server("github", { secretHeaders: ["Authorization"] }), server("linear", { signedIn: true })];

test("a connected connector: «Отключить» is an icon at the end of its row with a tooltip, no second line", async () => {
  await mount({ connectors: CONNECTED, servers: SERVERS });
  const linear = within(row("Linear")).getByRole("button", { name: "Отключить" });
  expect(linear.getAttribute("title")).toBe("Отключить");
  expect(linear.textContent).toBe("");
  expect(row("Linear").lastElementChild).toBe(linear);
  // After the state.
  const state = within(row("Linear")).getByText(/подключён · 84 инструмента · вход через браузер/);
  expect(state.compareDocumentPosition(linear) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(allInRow("Linear")).toBe(true);
  // A token: «Заменить токен» an icon too, «Отключить» still last.
  const replace = within(row("GitHub")).getByRole("button", { name: "Заменить токен" });
  expect(replace.getAttribute("title")).toBe("Заменить токен");
  expect(row("GitHub").lastElementChild).toBe(within(row("GitHub")).getByRole("button", { name: "Отключить" }));
  expect(allInRow("GitHub")).toBe(true);
  fireEvent.click(replace);
  expect(within(card("GitHub")).getByLabelText("Токен GitHub")).toBeTruthy();
  expect(within(row("GitHub")).queryByRole("button", { name: "Заменить токен" })).toBeNull();
});

test("the icon is a button reached by the keyboard and asks the same confirmation as before", async () => {
  const d = await mount({ connectors: CONNECTED, servers: SERVERS });
  const icon = within(row("Linear")).getByRole("button", { name: "Отключить" });
  expect(icon.tagName).toBe("BUTTON");
  expect(icon.tabIndex).toBe(0);
  icon.focus();
  expect(document.activeElement).toBe(icon);
  fireEvent.click(icon);
  const dialog = screen.getByRole("dialog", { name: "Отключить Linear?" });
  expect(dialog.textContent).toContain("Code Gremlin выйдет из Linear");
  fireEvent.click(within(dialog).getByRole("button", { name: "Отключить" }));
  expect(d.of("connectors.disconnect").at(-1)).toMatchObject({ id: "linear" });
});

test("not connected: «Войти токеном» is a compact button in the row next to «Подключить»", async () => {
  await mount();
  const connect = within(row("Linear")).getByRole("button", { name: "Подключить" });
  const token = within(row("Linear")).getByRole("button", { name: "Войти токеном" });
  expect(connect.nextElementSibling).toBe(token);
  expect(within(card("Linear")).queryByRole("button", { name: "Отключить" })).toBeNull();
  expect(allInRow("Linear")).toBe(true);
});

test("English: the icon's name and tooltip are «Disconnect»", async () => {
  await mount({ connectors: CONNECTED, servers: SERVERS, lang: "en" });
  const icon = within(row("Linear")).getByRole("button", { name: "Disconnect" });
  expect(icon.getAttribute("title")).toBe("Disconnect");
  expect(within(row("GitHub")).getByRole("button", { name: "Replace token" }).getAttribute("title")).toBe("Replace token");
});

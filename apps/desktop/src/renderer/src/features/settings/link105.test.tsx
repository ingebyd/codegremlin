// LINK-105: the «Коннекторы» section in the window, the MCP list without connector servers, the right panel's
// «Коннекторы: нужно переподключить N», and a daemon from before protocol 15.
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
const fail = (d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], code: string, params: Record<string, unknown> = {}) => answer(d, t, { t: "error", code, params });
const broadcast = (d: FakeDaemon, connectors: ConnectorInfo[]) => d.push({ t: "connectors", connectors } as ServerMessage);
const globals = (d: FakeDaemon, servers: McpServerInfo[]) => d.push({ t: "mcpServers", servers } as ServerMessage);

/** The window with the connectors the daemon has; `section` opens the settings there. */
async function mount({ connectors = [GITHUB, LINEAR], servers = [], section = "connectors", protocolVersion }: { connectors?: ConnectorInfo[]; servers?: McpServerInfo[]; section?: "connectors" | null; protocolVersion?: number } = {}) {
  const d = new FakeDaemon({ sessions: [session()], ...(protocolVersion !== undefined ? { protocolVersion } : {}) });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await globals(d, servers);
  if (protocolVersion === undefined) await answer(d, "connectors.list", { t: "connectors", connectors });
  if (section) {
    act(() => settingsActions.open(section));
    await settle();
  }
  return d;
}

const card = (name: string) => screen.getByRole("listitem", { name });

test("the menu has «Коннекторы»; a card per connector with what it gives, its state, tools and how it signed in", async () => {
  const d = await mount({ connectors: [{ ...GITHUB, status: "connected", signedInWith: "token", hasToken: true, toolCount: 41 }, LINEAR], servers: [server("github", { secretHeaders: ["Authorization"] })] });
  expect(screen.getByRole("button", { name: "Коннекторы" }).getAttribute("aria-current")).toBe("page");
  expect(screen.getByRole("heading", { name: "Коннекторы" })).toBeTruthy();
  // The section asks again for fresh tool counts.
  expect(d.of("connectors.list").length).toBeGreaterThanOrEqual(2);
  expect(card("GitHub").textContent).toContain("Репозитории, issues и pull requests");
  expect(card("GitHub").textContent).toContain("подключён · 41 инструмент · вход токеном");
  expect(within(card("GitHub")).getByText("Токен задан")).toBeTruthy();
  expect(card("Linear").textContent).toContain("Задачи, проекты и комментарии");
  expect(card("Linear").textContent).toContain("не подключён");
  expect(within(card("Linear")).getByRole("button", { name: "Подключить" })).toBeTruthy();
  // Error state: the error by its code.
  await broadcast(d, [GITHUB, { ...LINEAR, status: "error", error: { code: "connector_url_mismatch", params: { id: "linear" } } }]);
  expect(card("Linear").textContent).toContain("ошибка");
  expect(card("Linear").textContent).toContain("Запись коннектора указывает на другой адрес");
  expect(within(card("Linear")).getByRole("button", { name: "Повторить" })).toBeTruthy();
});

test("OAuth: «Подключить» opens the sign-in, «Ждём входа» with «Отменить»; an abandoned one is «Вход не завершён»", async () => {
  const d = await mount();
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Подключить" }));
  expect(d.of("connectors.connect").at(-1)).toMatchObject({ id: "linear" });
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "linear", loginId: "L1", url: "https://mcp.linear.app/authorize?x=1" });
  expect(open).toHaveBeenCalledWith("https://mcp.linear.app/authorize?x=1", "_blank");
  await broadcast(d, [GITHUB, { ...LINEAR, status: "needs_auth" }]);
  expect(card("Linear").textContent).toContain("ждём входа в браузере");
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Открыть страницу входа снова" }));
  expect(open).toHaveBeenCalledTimes(2);
  // «Отменить»: nothing worked yet, so the connector goes away again.
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Отменить" }));
  // The sign-in itself is cancelled by its id (LINK-106): the page opened in the browser no longer signs in.
  expect(d.of("mcp.cancelLogin").at(-1)).toMatchObject({ loginId: "L1" });
  expect(d.of("connectors.disconnect").at(-1)).toMatchObject({ id: "linear" });
  await d.push({ t: "mcpLoginResult", loginId: "L1", name: "linear", scope: "global", project: null, ok: false, error: { code: "mcp_oauth_cancelled", params: { name: "linear" } } });
  await answer(d, "connectors.disconnect", { t: "connector", connector: LINEAR });
  await broadcast(d, [GITHUB, LINEAR]);
  expect(card("Linear").textContent).toContain("не подключён");
  expect(within(card("Linear")).queryByRole("alert")).toBeNull();

  // Again; the browser never comes back: «Вход не завершён» with «Повторить» and «Отменить», not an error.
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Подключить" }));
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "linear", loginId: "L2", url: "https://mcp.linear.app/authorize?x=2" });
  await broadcast(d, [GITHUB, { ...LINEAR, status: "needs_auth", error: { code: "mcp_unauthorized", params: { name: "linear" } } }]);
  await d.push({ t: "mcpLoginResult", loginId: "L2", name: "linear", scope: "global", project: null, ok: false, error: { code: "mcp_oauth_cancelled", params: { name: "linear" } } });
  expect(card("Linear").textContent).toContain("вход не завершён");
  expect(card("Linear").textContent).not.toContain("ошибка");
  expect(within(card("Linear")).queryByRole("alert")).toBeNull();
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Повторить" }));
  expect(d.of("connectors.connect").at(-1)).toMatchObject({ id: "linear" });
  await fail(d, "connectors.connect", "mcp_oauth_unreachable", { name: "linear" });
  expect(within(card("Linear")).getByRole("alert").textContent).toBe("Сервер авторизации не отвечает");
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Отменить" }));
  expect(d.of("connectors.disconnect")).toHaveLength(2);
});

test("token: GitHub asks for it right away (masked, where to get it); after saving only «Токен задан»", async () => {
  const d = await mount();
  const gh = card("GitHub");
  expect(gh.textContent).toContain("GitHub не пускает приложения без своей регистрации по OAuth");
  expect(within(gh).queryByRole("button", { name: "Подключить" })).toBeNull();
  const field = within(gh).getByLabelText("Токен GitHub") as HTMLInputElement;
  expect(field.type).toBe("password");
  expect(gh.textContent).toContain("права Contents, Issues и Pull requests");
  fireEvent.click(within(gh).getByRole("button", { name: "Создать токен" }));
  expect(open).toHaveBeenCalledWith("https://github.com/settings/personal-access-tokens", "_blank");
  const save = within(gh).getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(field, { target: { value: "github_pat_SECRET" } });
  fireEvent.click(save);
  expect(d.of("connectors.setToken").at(-1)).toMatchObject({ id: "github", token: "github_pat_SECRET" });
  // The field does not keep the token.
  expect(field.value).toBe("");
  // A refused token says so.
  await fail(d, "connectors.setToken", "connector_token_invalid", { id: "github" });
  expect(within(card("GitHub")).getByRole("alert").textContent).toBe("Токен не подходит: вставьте его целиком, без пробелов");
  fireEvent.change(within(card("GitHub")).getByLabelText("Токен GitHub"), { target: { value: "github_pat_SECRET" } });
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Сохранить" }));
  const connected: ConnectorInfo = { ...GITHUB, status: "connected", signedInWith: "token", hasToken: true, toolCount: 2 };
  await answer(d, "connectors.setToken", { t: "connector", connector: connected });
  await broadcast(d, [connected, LINEAR]);
  expect(within(card("GitHub")).queryByLabelText("Токен GitHub")).toBeNull();
  expect(within(card("GitHub")).getByText("Токен задан")).toBeTruthy();
  expect(document.body.textContent).not.toContain("github_pat_SECRET");

  // «Войти токеном» on the OAuth connector: the same field, closed with «Отмена».
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Войти токеном" }));
  expect(within(card("Linear")).getByLabelText("Токен Linear")).toBeTruthy();
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Отмена" }));
  expect(within(card("Linear")).queryByLabelText("Токен Linear")).toBeNull();
});

test("«Отключить» asks first; for a token it says the service keeps it and links to where to revoke it", async () => {
  const d = await mount({
    connectors: [
      { ...GITHUB, status: "connected", signedInWith: "token", hasToken: true, toolCount: 41 },
      { ...LINEAR, status: "connected", signedInWith: "oauth", toolCount: 20 },
    ],
    servers: [server("github", { secretHeaders: ["Authorization"] }), server("linear", { signedIn: true })],
  });
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Отключить" }));
  let dialog = screen.getByRole("dialog", { name: "Отключить GitHub?" });
  expect(dialog.textContent).toContain("Токен удаляется из Code Gremlin, но в GitHub он остаётся действующим");
  fireEvent.click(within(dialog).getByRole("button", { name: "страница токенов GitHub" }));
  expect(open).toHaveBeenCalledWith("https://github.com/settings/personal-access-tokens", "_blank");
  fireEvent.click(within(dialog).getByRole("button", { name: "Отключить" }));
  expect(d.of("connectors.disconnect").at(-1)).toMatchObject({ id: "github" });
  await answer(d, "connectors.disconnect", { t: "connector", connector: GITHUB });
  expect(screen.queryByRole("dialog")).toBeNull();
  // OAuth: no revocation link, signing out is the daemon's.
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Отключить" }));
  dialog = screen.getByRole("dialog", { name: "Отключить Linear?" });
  expect(dialog.textContent).toContain("Code Gremlin выйдет из Linear");
  expect(within(dialog).queryByRole("button", { name: /страница токенов/ })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(d.of("connectors.disconnect")).toHaveLength(1);
});

test("«Переподключить» when the service refused stored credentials; the right panel counts them and leads to the section", async () => {
  const refused = { code: "mcp_unauthorized" as const, params: { name: "linear" } };
  const d = await mount({
    section: null,
    connectors: [{ ...GITHUB, status: "needs_auth", hasToken: true, error: { code: "mcp_unauthorized", params: { name: "github" } } }, { ...LINEAR, status: "needs_auth", error: refused }],
    servers: [server("github", { secretHeaders: ["Authorization"], state: { status: "needs_auth" } }), server("linear", { signedIn: true, state: { status: "needs_auth" } })],
  });
  act(() => useOpenSessionStore.setState({ openSessionId: "s1" }));
  await settle();
  const line = screen.getByRole("button", { name: "Коннекторы: нужно переподключить 2" });
  fireEvent.click(line);
  await settle();
  expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "connectors" });
  expect(card("Linear").textContent).toContain("нужно переподключить");
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Переподключить" }));
  expect(d.of("connectors.connect").at(-1)).toMatchObject({ id: "linear" });
  // GitHub has no OAuth: «Переподключить» asks for a new token.
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Переподключить" }));
  expect(within(card("GitHub")).getByLabelText("Токен GitHub")).toBeTruthy();
  // Fixed: the line goes.
  act(() => settingsActions.close());
  await broadcast(d, [{ ...GITHUB, status: "connected", signedInWith: "token", hasToken: true }, { ...LINEAR, status: "connected", signedInWith: "oauth" }]);
  expect(screen.queryByRole("button", { name: /Коннекторы: нужно переподключить/ })).toBeNull();
});

test("connector servers stay out of the «MCP» list", async () => {
  const d = await mount({ section: null, servers: [server("linear", { signedIn: true })] });
  act(() => settingsActions.open("mcp"));
  await settle();
  await answer(d, "mcp.list", {
    t: "mcpServers",
    servers: [server("linear", { signedIn: true }), { name: "docs", scope: "global", transport: "http", url: "https://docs.example.com/mcp", headers: {}, secretHeaders: [], state: { status: "idle" } }],
  });
  expect(screen.getByRole("listitem", { name: "docs" })).toBeTruthy();
  expect(screen.queryByRole("listitem", { name: "linear" })).toBeNull();
});

test("a daemon before protocol 15: no «Коннекторы», no list asked, no panel line", async () => {
  const d = await mount({ section: null, protocolVersion: 14 });
  act(() => settingsActions.open("mcp"));
  await settle();
  expect(screen.queryByRole("button", { name: "Коннекторы" })).toBeNull();
  expect(screen.getByRole("button", { name: "MCP" })).toBeTruthy();
  expect(d.of("connectors.list")).toHaveLength(0);
  // Left on «Коннекторы» (a newer daemon was there before): «MCP» shows instead.
  act(() => settingsActions.select("connectors"));
  await settle();
  expect(screen.getByRole("heading", { name: "MCP" })).toBeTruthy();
  expect(d.of("connectors.list")).toHaveLength(0);
});

test("a revoked OAuth grant (no credentials left) asks to reconnect, not «Вход не завершён»; «Отменить» of a reconnect keeps the connector", async () => {
  const d = await mount({ section: null, connectors: [GITHUB, { ...LINEAR, status: "needs_auth", error: { code: "mcp_unauthorized", params: { name: "linear" } } }], servers: [server("linear", { signedIn: false, state: { status: "needs_auth" } })] });
  act(() => useOpenSessionStore.setState({ openSessionId: "s1" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Коннекторы: нужно переподключить 1" }));
  await settle();
  expect(card("Linear").textContent).toContain("нужно переподключить");
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Переподключить" }));
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "linear", loginId: "L9", url: "https://mcp.linear.app/authorize?x=9" });
  expect(card("Linear").textContent).toContain("ждём входа в браузере");
  // A reconnect is only not waited for any more: the connector stays.
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Не ждать" }));
  expect(d.of("connectors.disconnect")).toHaveLength(0);
  // The daemon cancels that sign-in (LINK-106): its page in the browser does not sign in later.
  expect(d.of("mcp.cancelLogin")).toEqual([expect.objectContaining({ loginId: "L9" })]);
  await answer(d, "mcp.cancelLogin", { t: "mcpLoginCancel", loginId: "L9", cancelled: true });
  expect(card("Linear").textContent).toContain("нужно переподключить");
});

test("a daemon before protocol 16 has no command to cancel one sign-in: «Не ждать» only ends the wait here", async () => {
  const d = await mount({ section: null, protocolVersion: 15, connectors: [GITHUB, { ...LINEAR, status: "needs_auth" }], servers: [server("linear", { signedIn: false, state: { status: "needs_auth" } })] });
  await answer(d, "connectors.list", { t: "connectors", connectors: [GITHUB, { ...LINEAR, status: "needs_auth", error: { code: "mcp_unauthorized", params: { name: "linear" } } }] });
  act(() => settingsActions.open("connectors"));
  await settle();
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Переподключить" }));
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "linear", loginId: "L7", url: "https://mcp.linear.app/authorize?x=7" });
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Не ждать" }));
  expect(d.of("mcp.cancelLogin")).toHaveLength(0);
  expect(card("Linear").textContent).toContain("нужно переподключить");
});

test("a failed connector with its credentials retries by restarting its server; a sign-in a reconnect forgot is not waited for", async () => {
  const d = await mount({ connectors: [{ ...GITHUB, status: "error", hasToken: true, error: { code: "mcp_timeout", params: { name: "github" } } }, LINEAR], servers: [server("github", { secretHeaders: ["Authorization"], state: { status: "error" } })] });
  expect(card("GitHub").textContent).toContain("Сервер не ответил вовремя");
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Повторить" }));
  expect(d.of("mcp.restart").at(-1)).toMatchObject({ name: "github" });
  expect(within(card("GitHub")).queryByLabelText("Токен GitHub")).toBeNull();
  // A sign-in started, then the link drops and comes back while the section is closed: no endless «ждём входа».
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Подключить" }));
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "linear", loginId: "L1", url: "https://mcp.linear.app/authorize?x=1" });
  act(() => settingsActions.select("mcp"));
  await d.drop({});
  await settle();
  await answer(d, "connectors.list", { t: "connectors", connectors: [GITHUB, { ...LINEAR, status: "needs_auth" }] });
  act(() => settingsActions.select("connectors"));
  await settle();
  expect(card("Linear").textContent).not.toContain("ждём входа в браузере");
});

test("a marked entry no connector card manages (renamed by hand) stays in «MCP», where it can be removed", async () => {
  const d = await mount({ section: null });
  act(() => settingsActions.open("mcp"));
  await settle();
  await answer(d, "mcp.list", { t: "mcpServers", servers: [server("linear"), server("linear-old", { connector: "linear", state: { status: "error" } })] });
  expect(screen.queryByRole("listitem", { name: "linear" })).toBeNull();
  expect(screen.getByRole("listitem", { name: "linear-old" })).toBeTruthy();
});

test("a first sign-in under way is not counted as a reconnect; a name taken by the user's own server leads to «MCP»", async () => {
  const d = await mount();
  fireEvent.click(within(card("Linear")).getByRole("button", { name: "Подключить" }));
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "linear", loginId: "L1", url: "https://mcp.linear.app/authorize?x=1" });
  await broadcast(d, [{ ...GITHUB, status: "error", error: { code: "connector_name_taken", params: { id: "github", name: "github" } } }, { ...LINEAR, status: "needs_auth" }]);
  expect(card("GitHub").textContent).toContain("У вас уже есть свой MCP-сервер «github»");
  expect(within(card("GitHub")).queryByRole("button", { name: "Отключить" })).toBeNull();
  expect(within(card("GitHub")).queryByRole("button", { name: "Повторить" })).toBeNull();
  act(() => useOpenSessionStore.setState({ openSessionId: "s1" }));
  act(() => settingsActions.close());
  await settle();
  expect(screen.queryByRole("button", { name: /Коннекторы: нужно переподключить/ })).toBeNull();
  act(() => settingsActions.open("connectors"));
  await settle();
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Открыть раздел MCP" }));
  expect(useSettingsStore.getState().section).toBe("mcp");
});

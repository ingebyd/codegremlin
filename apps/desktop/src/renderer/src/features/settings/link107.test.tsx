// LINK-107: GitHub signs in by a code (the device flow). «Подключить» shows the code large with «Скопировать код» and
// «Открыть GitHub», the wait with «Отменить» and until when the code is good; «Войти токеном» stays the fallback;
// the code's end and a refusal on GitHub's page are said in their own words.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ConnectorInfo, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { resetConnectionsUi } from "./connections/connected";
import { resetConnectorsUi } from "./connectors/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { resetMcpUi } from "./mcp/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

const GITHUB: ConnectorInfo = {
  id: "github",
  name: "GitHub",
  url: "https://api.githubcopilot.com/mcp/",
  docs: "https://docs.github.com/mcp",
  tokenDocs: "https://github.com/settings/personal-access-tokens",
  auth: "oauth",
  oauth: { available: true },
  signIn: "device",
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
  signIn: "browser",
  status: "not_connected",
  hasToken: false,
};
const PAGE = "https://github.com/login/device";

let open: ReturnType<typeof vi.fn>;
let writeText: ReturnType<typeof vi.fn>;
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
  writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(cleanup);

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}
const broadcast = (d: FakeDaemon, connectors: ConnectorInfo[]) => d.push({ t: "connectors", connectors } as ServerMessage);
const loginEnd = (d: FakeDaemon, loginId: string, error?: string) =>
  d.push({ t: "mcpLoginResult", loginId, name: "github", scope: "global", project: null, ok: !error, ...(error ? { error: { code: error, params: { name: "github" } } } : {}) } as ServerMessage);

async function mount(connectors: ConnectorInfo[] = [GITHUB, LINEAR]) {
  const d = new FakeDaemon({ sessions: [session()] });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "mcpServers", servers: [] } as ServerMessage);
  await answer(d, "connectors.list", { t: "connectors", connectors });
  act(() => settingsActions.open("connectors"));
  await settle();
  return d;
}

const card = (name: string) => screen.getByRole("listitem", { name });

/** «Подключить» of GitHub, answered with a device code that ends at `expiresAt`. */
async function connectGithub(d: FakeDaemon, loginId: string, expiresAt = new Date(2026, 10, 27, 14, 35).getTime()) {
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Подключить" }));
  expect(d.of("connectors.connect").at(-1)).toMatchObject({ id: "github" });
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "github", loginId, url: PAGE, device: { userCode: "WDJB-MJHT", verificationUri: PAGE, expiresAt } });
  await broadcast(d, [{ ...GITHUB, status: "needs_auth" }, LINEAR]);
}

test("GitHub: «Подключить» by default, no text about OAuth not letting the app in; «Войти токеном» is the fallback", async () => {
  await mount();
  const gh = card("GitHub");
  expect(within(gh).getByRole("button", { name: "Подключить" })).toBeTruthy();
  expect(gh.textContent).not.toContain("не пускает");
  expect(within(gh).queryByLabelText("Токен GitHub")).toBeNull();
  fireEvent.click(within(gh).getByRole("button", { name: "Войти токеном" }));
  expect(within(card("GitHub")).getByLabelText("Токен GitHub")).toBeTruthy();
});

test("the code large, «Скопировать код» copies it, «Открыть GitHub» opens the page; the card waits until when it is good", async () => {
  const d = await mount();
  await connectGithub(d, "D1");
  // LINK-108: the code is copied and the page opened by themselves (link108.test.tsx); the buttons do both again.
  expect(open).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledTimes(1);
  const gh = card("GitHub");
  expect(gh.textContent).toContain("ждём ввода кода");
  expect(within(gh).getByLabelText("Код для входа в GitHub").textContent).toBe("WDJB-MJHT");
  expect(gh.textContent).toContain("Код действует до 14:35");
  fireEvent.click(within(gh).getByRole("button", { name: "Скопировать код" }));
  await settle();
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith("WDJB-MJHT");
  expect(within(card("GitHub")).getByRole("button", { name: "Скопировано" })).toBeTruthy();
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Открыть GitHub" }));
  expect(open).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenLastCalledWith(PAGE, "_blank");
  // No browser sign-in line of the OAuth flow, no token field while waiting.
  expect(card("GitHub").textContent).not.toContain("Открыть страницу входа снова");
  expect(within(card("GitHub")).queryByRole("button", { name: "Войти токеном" })).toBeNull();

  // Signed in: the code goes, the card is connected.
  await loginEnd(d, "D1");
  await broadcast(d, [{ ...GITHUB, status: "connected", signedInWith: "oauth", toolCount: 41 }, LINEAR]);
  expect(card("GitHub").textContent).toContain("подключён · 41 инструмент · вход через браузер");
  expect(within(card("GitHub")).queryByLabelText("Код для входа в GitHub")).toBeNull();
});

test("a copy the system refuses says so (the code can be selected by hand)", async () => {
  writeText.mockImplementation(() => Promise.reject(new Error("denied")));
  const d = await mount();
  await connectGithub(d, "D2");
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Скопировать код" }));
  await settle();
  expect(card("GitHub").textContent).toContain("Не удалось скопировать");
});

test("«Отменить» cancels the device login by its id and takes the connector back; the code ended or refused: own words, «Повторить»", async () => {
  const d = await mount();
  await connectGithub(d, "D3");
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Отменить" }));
  expect(d.of("mcp.cancelLogin").at(-1)).toMatchObject({ loginId: "D3" });
  expect(d.of("connectors.disconnect").at(-1)).toMatchObject({ id: "github" });
  await loginEnd(d, "D3", "mcp_oauth_cancelled");
  await answer(d, "connectors.disconnect", { t: "connector", connector: GITHUB });
  await broadcast(d, [GITHUB, LINEAR]);
  expect(within(card("GitHub")).queryByLabelText("Код для входа в GitHub")).toBeNull();
  expect(within(card("GitHub")).queryByRole("alert")).toBeNull();

  // The code ends before it is entered.
  await connectGithub(d, "D4");
  await loginEnd(d, "D4", "mcp_oauth_timeout");
  expect(within(card("GitHub")).getByRole("alert").textContent).toBe("Код устарел: подключите снова, чтобы получить новый");
  expect(card("GitHub").textContent).toContain("Вход в GitHub не завершён");
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Повторить" }));
  expect(d.of("connectors.connect")).toHaveLength(3);
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "github", loginId: "D5", url: PAGE, device: { userCode: "ABCD-EFGH", verificationUri: PAGE, expiresAt: Date.now() + 900_000 } });
  expect(within(card("GitHub")).getByLabelText("Код для входа в GitHub").textContent).toBe("ABCD-EFGH");
  await loginEnd(d, "D5", "mcp_oauth_denied");
  expect(within(card("GitHub")).getByRole("alert").textContent).toBe("Доступ не разрешён на странице GitHub");
});

test("«Отключить» of a GitHub signed in by the code says the app's access stays on GitHub and links to where to revoke it", async () => {
  const d = await mount([{ ...GITHUB, status: "connected", signedInWith: "oauth", toolCount: 41 }, LINEAR]);
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Отключить" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Доступ приложения в GitHub при этом остаётся");
  fireEvent.click(within(dialog).getByRole("button", { name: "приложения с доступом в GitHub" }));
  expect(open).toHaveBeenCalledWith("https://github.com/settings/applications", "_blank");
  fireEvent.click(within(dialog).getByRole("button", { name: "Отключить" }));
  expect(d.of("connectors.disconnect").at(-1)).toMatchObject({ id: "github" });
});

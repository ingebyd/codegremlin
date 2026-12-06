// MCP-181: who gets a server from the settings. The label next to a server's name («Глобальный», «N проектов» with
// the projects in its tooltip), the switch «Глобальный» and the multi-select of projects in the MCP form and on a
// connector's card, «Выбрать папку…».
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ConnectorInfo, McpServerInfo, ServerMessage } from "@code-gremlin/client";
import type { AgentApi } from "../../../../shared/api";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { resetConnectionsUi } from "./connections/connected";
import { resetConnectorsUi } from "./connectors/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { resetMcpUi } from "./mcp/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

const GREMLIN = "/Users/me/dev/Code-Gremlin";
const SITE = "/Users/me/dev/site";
const SESSIONS = [
  session({ id: "s1", repoRoot: GREMLIN, cwd: GREMLIN }),
  // A second session of the same project (a trailing slash too): offered once.
  session({ id: "s2", repoRoot: `${GREMLIN}/`, cwd: GREMLIN, createdAt: 2 }),
  session({ id: "s3", repoRoot: SITE, cwd: SITE, createdAt: 3 }),
  // Neither a chat nor a session without a folder is a project.
  session({ id: "c1", repoRoot: "", cwd: "", chat: true, createdAt: 4 }),
  session({ id: "x1", repoRoot: "/Users/me/.code-gremlin/scratch/x1", cwd: "/Users/me/.code-gremlin/scratch/x1", scratch: true, createdAt: 5 }),
];

const stdio = (name: string, over: Partial<McpServerInfo> = {}): McpServerInfo => ({ name, scope: "global", transport: "stdio", command: "npx", args: [name], env: {}, secretEnv: [], state: { status: "idle" }, ...over });

const GITHUB: ConnectorInfo = {
  id: "github",
  name: "GitHub",
  url: "https://api.githubcopilot.com/mcp/",
  docs: "https://docs.github.com/mcp",
  tokenDocs: "https://github.com/settings/personal-access-tokens",
  auth: "token",
  oauth: { available: false, code: "oauth_unavailable", reason: "no_dynamic_registration" },
  status: "connected",
  signedInWith: "token",
  hasToken: true,
  toolCount: 41,
};
const githubServer: McpServerInfo = { name: "github", scope: "global", transport: "http", url: GITHUB.url, headers: {}, secretHeaders: ["Authorization"], connector: "github", state: { status: "ready", toolCount: 41 } };

let pickFolder: ReturnType<typeof vi.fn>;
beforeEach(() => {
  pickFolder = vi.fn(async () => null);
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder,
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  defaultsActions.load(undefined);
  resetConnectionsUi();
  resetMcpUi();
  resetConnectorsUi();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}

async function mount(section: "mcp" | "connectors", servers: McpServerInfo[], connectors: ConnectorInfo[] = [GITHUB], protocolVersion?: number, open?: string) {
  const d = new FakeDaemon({ sessions: SESSIONS, ...(protocolVersion !== undefined ? { protocolVersion } : {}) });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "mcpServers", servers } as ServerMessage);
  await answer(d, "connectors.list", { t: "connectors", connectors });
  if (open) act(() => useOpenSessionStore.setState({ openSessionId: open }));
  await settle();
  act(() => settingsActions.open(section));
  await settle();
  if (section === "mcp") {
    await answer(d, "mcp.list", { t: "mcpServers", ...(open ? { project: GREMLIN, root: GREMLIN } : {}), servers });
    await answer(d, "mcp.settings", { t: "mcpSettings", settings: { mode: "auto", threshold: 20 } });
  }
  return d;
}

const row = (name: string) => screen.getByRole("listitem", { name });

test("the list: «Глобальный» or «N проектов» next to the name, the projects in the tooltip; a connector's card too", async () => {
  await mount("mcp", [stdio("fs"), stdio("db", { projects: [GREMLIN, SITE] })], [{ ...GITHUB, projects: [SITE] }]);
  expect(within(row("fs")).getByText("Глобальный")).toBeTruthy();
  const limited = within(row("db")).getByText("2 проекта");
  expect(limited.getAttribute("title")).toBe("~/dev/Code-Gremlin\n~/dev/site");
  act(() => settingsActions.open("connectors"));
  await settle();
  // The label in the head and the value of «Доступ» on the card: both name the project in the tooltip.
  const labels = within(row("GitHub")).getAllByText("1 проект");
  expect(labels).toHaveLength(2);
  expect(labels[0]!.getAttribute("title")).toBe("~/dev/site");
});

test("adding: the switch «Глобальный» is on; off, a multi-select of the sessions' projects; none chosen is refused", async () => {
  const d = await mount("mcp", [stdio("fs")]);
  fireEvent.click(screen.getByRole("button", { name: "Добавить сервер" }));
  const form = screen.getByRole("form", { name: "Новый MCP-сервер" });
  fireEvent.change(within(form).getByLabelText("Имя"), { target: { value: "db" } });
  fireEvent.change(within(form).getByLabelText("Команда"), { target: { value: "npx" } });
  const toggle = within(form).getByRole("switch", { name: "Глобальный" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(within(form).queryByRole("button", { name: "Проекты" })).toBeNull();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  const picker = within(form).getByRole("button", { name: "Проекты" });
  expect(picker.textContent).toContain("Выберите проекты");
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("mcp.add")).toHaveLength(0);
  expect(within(form).getByRole("alert").textContent).toBe("Выберите хотя бы один проект или включите «Глобальный»");

  fireEvent.click(picker);
  const menu = screen.getByRole("menu");
  // Each project once, by its folder; no chat, no session without a folder; «Выбрать папку…» last.
  expect(within(menu).getAllByRole("menuitemcheckbox").map((x) => x.textContent)).toEqual(["~/dev/Code-Gremlin", "~/dev/site"]);
  expect(within(menu).getByRole("menuitem", { name: "Выбрать папку…" })).toBeTruthy();
  fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "~/dev/Code-Gremlin" }));
  // The menu stays open for more.
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/site" }));
  expect(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/site" }).getAttribute("aria-checked")).toBe("true");
  expect(picker.textContent).toContain("2 проекта");
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/site" }));
  expect(picker.textContent).toContain("1 проект");
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("mcp.add").at(-1)!.server).toEqual({ type: "stdio", command: "npx", projects: [GREMLIN] });
});

test("a new global server sends no `projects`; editing goes only with a change, `null` makes it global again", async () => {
  const d = await mount("mcp", [stdio("db", { projects: [SITE] })]);
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты db" }));
  fireEvent.click(within(row("db")).getByRole("button", { name: "Изменить" }));
  const form = screen.getByRole("form", { name: "db" });
  expect(within(form).getByRole("switch", { name: "Глобальный" }).getAttribute("aria-checked")).toBe("false");
  expect(within(form).getByRole("button", { name: "Проекты" }).textContent).toContain("1 проект");
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({});
  await answer(d, "mcp.update", { t: "error", code: "config_write_failed", params: {} });
  fireEvent.click(within(form).getByRole("switch", { name: "Глобальный" }));
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({ projects: null });
  await answer(d, "mcp.update", { t: "error", code: "config_write_failed", params: {} });
  // Off again: the projects chosen before come back.
  fireEvent.click(within(form).getByRole("switch", { name: "Глобальный" }));
  expect(within(form).getByRole("button", { name: "Проекты" }).textContent).toContain("1 проект");
});

test("«Выбрать папку…» adds the folder picked (without its trailing slash); cancelled, nothing changes", async () => {
  const d = await mount("mcp", []);
  fireEvent.click(screen.getByRole("button", { name: "Добавить сервер" }));
  const form = screen.getByRole("form", { name: "Новый MCP-сервер" });
  fireEvent.change(within(form).getByLabelText("Имя"), { target: { value: "db" } });
  fireEvent.change(within(form).getByLabelText("Команда"), { target: { value: "npx" } });
  fireEvent.click(within(form).getByRole("switch", { name: "Глобальный" }));
  const picker = within(form).getByRole("button", { name: "Проекты" });
  fireEvent.click(picker);
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Выбрать папку…" }));
  await settle();
  expect(pickFolder).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(picker.textContent).toContain("Выберите проекты");
  pickFolder.mockImplementation(async () => "/Users/me/dev/other/");
  fireEvent.click(picker);
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Выбрать папку…" }));
  await settle();
  expect(picker.textContent).toContain("1 проект");
  fireEvent.click(picker);
  expect(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/other" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("mcp.add").at(-1)!.server).toEqual({ type: "stdio", command: "npx", projects: ["/Users/me/dev/other"] });
});

test("a connector's «Доступ» saves at each change; off with none chosen waits for a project", async () => {
  const d = await mount("connectors", [githubServer]);
  const card = row("GitHub");
  const access = within(card).getByRole("group", { name: "Доступ" });
  fireEvent.click(within(access).getByRole("switch", { name: "Глобальный" }));
  expect(d.of("mcp.update")).toHaveLength(0);
  expect(access.textContent).toContain("Выберите хотя бы один проект");
  fireEvent.click(within(access).getByRole("button", { name: "Проекты" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/site" }));
  expect(d.of("mcp.update").at(-1)).toMatchObject({ name: "github", changes: { projects: [SITE] } });
  await answer(d, "mcp.update", { t: "mcpServerSaved", server: { ...githubServer, projects: [SITE] } });
  await d.push({ t: "connectors", connectors: [{ ...GITHUB, projects: [SITE] }] } as ServerMessage);
  expect(within(card).getAllByText("1 проект")).toHaveLength(2);
  fireEvent.click(within(access).getByRole("switch", { name: "Глобальный" }));
  expect(d.of("mcp.update").at(-1)).toMatchObject({ name: "github", changes: { projects: null } });
});

test("a daemon before protocol 44 cannot limit a server: no «Доступ», no label (codex round 1)", async () => {
  const d = await mount("mcp", [stdio("fs")], [GITHUB], 43);
  expect(within(row("fs")).queryByText("Глобальный")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Добавить сервер" }));
  const form = screen.getByRole("form", { name: "Новый MCP-сервер" });
  expect(within(form).queryByRole("switch", { name: "Глобальный" })).toBeNull();
  fireEvent.change(within(form).getByLabelText("Имя"), { target: { value: "db" } });
  fireEvent.change(within(form).getByLabelText("Команда"), { target: { value: "npx" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("mcp.add").at(-1)!.server).toEqual({ type: "stdio", command: "npx" });
  act(() => settingsActions.open("connectors"));
  await settle();
  expect(within(row("GitHub")).queryByRole("group", { name: "Доступ" })).toBeNull();
});

test("a project list changed elsewhere while the form is open blocks a save of the list (codex round 1)", async () => {
  const db = stdio("db", { projects: [GREMLIN, SITE] });
  const d = await mount("mcp", [db], [GITHUB], undefined, "s1");
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты db" }));
  fireEvent.click(within(row("db")).getByRole("button", { name: "Изменить" }));
  fireEvent.click(within(screen.getByRole("form", { name: "db" })).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.update", { t: "mcpServerSaved", server: db });
  // Reopen; another window takes SITE away while the form is open.
  fireEvent.click(within(row("db")).getByRole("button", { name: "Изменить" }));
  const form = screen.getByRole("form", { name: "db" });
  const n = d.of("mcp.update").length;
  await answer(d, "mcp.list", { t: "mcpServers", project: GREMLIN, root: GREMLIN, servers: [{ ...db, projects: [GREMLIN] }] });
  expect(within(row("db")).getAllByText(/проект/)[0]!.textContent).toBe("1 проект");
  // A save that leaves the list alone still goes.
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update")).toHaveLength(n + 1);
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({});
  await answer(d, "mcp.update", { t: "error", code: "config_write_failed", params: {} });
  // One that changes it would bring SITE back: refused.
  fireEvent.click(within(form).getByRole("button", { name: "Проекты" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/Code-Gremlin" }));
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update")).toHaveLength(n + 1);
  expect(within(form).getByRole("alert").textContent).toContain("изменили в другом окне");
});

test("a connector shows the list the daemon stored, also when it is the same as before (codex round 1)", async () => {
  const d = await mount("connectors", [githubServer], [{ ...GITHUB, projects: [GREMLIN] }]);
  const access = within(row("GitHub")).getByRole("group", { name: "Доступ" });
  fireEvent.click(within(access).getByRole("button", { name: "Проекты" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "~/dev/site" }));
  expect(within(access).getByRole("button", { name: "Проекты" }).textContent).toContain("2 проекта");
  // The daemon stored one project (the folder picked was inside the other's repository): the catalog does not change.
  await answer(d, "mcp.update", { t: "mcpServerSaved", server: { ...githubServer, projects: [GREMLIN] } });
  await settle();
  expect(within(access).getByRole("button", { name: "Проекты" }).textContent).toContain("1 проект");
});

test("the errors of a limit: a list the daemon refused, a daemon too old for it (codex round 2)", async () => {
  const { mcpErrorText } = await import("./mcp/errors");
  const i18n = createI18n("ru");
  expect(mcpErrorText(i18n.t, { code: "mcp_server_invalid", params: { field: "projects" } })).toBe("Проверьте список проектов: нужны полные пути папок");
  expect(mcpErrorText(i18n.t, { code: "unsupported_by_daemon" })).toBe("Демон старой версии не умеет ограничивать сервер проектами: обновите его");
});

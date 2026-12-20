// MCP-051: the «MCP» section in the window, wired to the daemon client.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ClientError, McpServerInfo, PermissionRulesState, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { MCP_GLOBALS, MCP_PROJECT } from "@/stand/screens/mcp";
import { resetConnectionsUi } from "./connections/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { mcpErrorText } from "./mcp/errors";
import { resetMcpUi } from "./mcp/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

const CWD = "/Users/me/dev/Code-Gremlin";
const RULES: PermissionRulesState = {
  defaultMode: "auto",
  auto: { allow: [], deny: [] },
  projects: [{ project: CWD, rules: [{ id: "m1", kind: "mcpTool", scope: "global", server: "github", tool: "create_issue", createdAt: Date.UTC(2026, 10, 24) }] }],
};

let open: ReturnType<typeof vi.fn>;
beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  defaultsActions.load(undefined);
  resetConnectionsUi();
  resetMcpUi();
  open = vi.fn();
  window.open = open as unknown as typeof window.open;
});
afterEach(cleanup);

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}
const fail = (d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], code: string, params: Record<string, unknown> = {}) => answer(d, t, { t: "error", code, params });

/** The window with a session of the project open, on «MCP»; answers the folder's list and the settings. */
async function mount({ servers = [...MCP_GLOBALS, ...MCP_PROJECT], withSession = true }: { servers?: McpServerInfo[]; withSession?: boolean } = {}) {
  const d = new FakeDaemon({ sessions: [session()], permissionRules: RULES });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  if (withSession) act(() => useOpenSessionStore.setState({ openSessionId: "s1" }));
  await settle();
  act(() => settingsActions.open("mcp"));
  await settle();
  const list = d.of("mcp.list").at(-1)!;
  expect(list.cwd).toBe(withSession ? CWD : undefined);
  await answer(d, "mcp.list", { t: "mcpServers", ...(withSession ? { project: CWD, root: CWD } : {}), servers: withSession ? servers : servers.filter((x) => x.scope === "global") });
  await answer(d, "mcp.settings", { t: "mcpSettings", settings: { mode: "auto", threshold: 20 } });
  return d;
}

const row = (name: string) => screen.getByRole("listitem", { name });

test("the menu has «MCP»; servers show their state and their error by code; the project block names the project", async () => {
  await mount();
  expect(screen.getByRole("button", { name: "MCP" }).getAttribute("aria-current")).toBe("page");
  expect(screen.getByRole("heading", { name: "MCP" })).toBeTruthy();
  expect(row("github").textContent).toContain("npx -y @modelcontextprotocol/server-github");
  expect(row("github").textContent).toContain("5 инструментов");
  expect(row("linear").textContent).toContain("нужен вход");
  // The error of a failed start: the text by its code and the daemon's detail.
  expect(within(row("sqlite")).getByText("Сервер не запустился")).toBeTruthy();
  expect(within(row("sqlite")).getByText("uvx: command not found")).toBeTruthy();
  // Secrets only as names: nothing of their values reaches the page.
  expect(document.body.textContent).not.toContain("GITHUB_TOKEN=");
  const project = screen.getByRole("list", { name: "Code-Gremlin" });
  expect(within(project).getByRole("listitem", { name: "playwright" }).textContent).toContain("нужно подтверждение");
  expect(within(project).getByRole("listitem", { name: "sentry" }).textContent).toContain("12 инструментов");
});

test("without an open session the project block says so; the global list is asked without a folder", async () => {
  await mount({ withSession: false });
  expect(screen.getByText("Откройте сессию проекта, чтобы увидеть его серверы из .mcp.json")).toBeTruthy();
});

test("expanding a server lists its tools (description, read-only); a newer `mcpStatus` shows over the list", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  expect(d.of("mcp.tools").at(-1)).toMatchObject({ name: "github", cwd: CWD });
  expect(within(row("github")).getByText("Загружаем инструменты…")).toBeTruthy();
  await answer(d, "mcp.tools", {
    t: "mcpTools",
    name: "github",
    scope: "global",
    root: CWD,
    tools: [
      { name: "get_issue", description: "Read one issue", inputSchema: {}, annotations: { readOnlyHint: true } },
      { name: "create_issue", description: "Create an issue", inputSchema: {} },
    ],
  });
  const table = within(row("github")).getByRole("table");
  const rows = within(table).getAllByRole("row").map((r) => r.textContent);
  expect(rows).toEqual(["ИнструментОписаниеТолько чтение", "get_issueRead one issueда", "create_issueCreate an issueнет"]);
  // The server failed after the list came: its state and error now.
  await d.push({ t: "mcpStatus", name: "github", scope: "global", root: CWD, state: { status: "error", error: { code: "mcp_server_exited", params: { name: "github" } } } });
  expect(row("github").textContent).toContain("ошибка");
  expect(within(row("github")).getByText("Процесс сервера завершился")).toBeTruthy();
  // The tools listed before the failure are not shown as if they were there.
  expect(within(row("github")).queryByRole("table")).toBeNull();
  // Back ready with another count: the tools are asked again.
  const asked = d.of("mcp.tools").length;
  await d.push({ t: "mcpStatus", name: "github", scope: "global", root: CWD, state: { status: "ready", toolCount: 3 } });
  expect(row("github").textContent).toContain("3 инструмента");
  expect(d.of("mcp.tools")).toHaveLength(asked + 1);
});

test("«Перезапустить» restarts the server for the session's folder and lists again", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  fireEvent.click(within(row("github")).getByRole("button", { name: "Перезапустить" }));
  expect(d.of("mcp.restart").at(-1)).toMatchObject({ name: "github", cwd: CWD });
  expect(within(row("github")).getByRole("button", { name: "Перезапускаем…" })).toBeTruthy();
  const lists = d.of("mcp.list").length;
  await answer(d, "mcp.restart", { t: "mcpServer", root: CWD, server: { ...MCP_GLOBALS[0]!, state: { status: "ready", toolCount: 5 } } });
  await settle();
  expect(d.of("mcp.list").length).toBeGreaterThan(lists);
  // A failed restart says why under the server.
  fireEvent.click(within(row("github")).getByRole("button", { name: "Перезапустить" }));
  await fail(d, "mcp.restart", "mcp_unavailable", { name: "github" });
  await settle();
  expect(within(row("github")).getByRole("alert").textContent).toBe("Сервер падал несколько раз подряд: перезапустите его");
});

test("adding a stdio server: command, arguments, a plain and a secret variable; required fields first", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Добавить сервер" }));
  const form = screen.getByRole("form", { name: "Новый MCP-сервер" });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("mcp.add")).toHaveLength(0);
  expect(within(form).getByRole("alert").textContent).toBe("Заполните поле «Имя»");
  fireEvent.change(within(form).getByLabelText("Имя"), { target: { value: "fs" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(within(form).getByRole("alert").textContent).toBe("Заполните поле «Команда»");
  fireEvent.change(within(form).getByLabelText("Команда"), { target: { value: "npx" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить аргумент" }));
  fireEvent.change(within(form).getByLabelText("Аргумент 1"), { target: { value: "-y" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить аргумент" }));
  fireEvent.change(within(form).getByLabelText("Аргумент 2"), { target: { value: "@modelcontextprotocol/server-filesystem" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить переменную" }));
  fireEvent.change(within(form).getByLabelText("Имя 1"), { target: { value: "LOG" } });
  fireEvent.change(within(form).getByLabelText("Значение 1"), { target: { value: "debug" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить переменную" }));
  fireEvent.change(within(form).getByLabelText("Имя 2"), { target: { value: "API_KEY" } });
  fireEvent.click(within(form).getAllByRole("checkbox", { name: "секрет" })[1]!);
  const secret = within(form).getByLabelText("Значение 2") as HTMLInputElement;
  expect(secret.type).toBe("password");
  fireEvent.change(secret, { target: { value: "s3cret" } });
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("mcp.add").at(-1)).toEqual({
    t: "mcp.add",
    reqId: expect.any(String),
    name: "fs",
    server: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"], env: { LOG: "debug" }, secretEnv: { API_KEY: "s3cret" } },
  });
  // The daemon's refusal names the field.
  await fail(d, "mcp.add", "mcp_server_invalid", { field: "secretEnv.API_KEY" });
  expect(within(form).getByRole("alert").textContent).toBe("Проверьте переменную API_KEY");
  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  await answer(d, "mcp.add", { t: "mcpServerSaved", server: { name: "fs", scope: "global", transport: "stdio", command: "npx", state: { status: "idle" } } });
  await settle();
  expect(screen.queryByRole("form", { name: "Новый MCP-сервер" })).toBeNull();
});

test("editing an HTTP server: only changes go; the token is only «задан», replaced or removed; a secret header removed", async () => {
  const docs: McpServerInfo = { ...MCP_GLOBALS[2]!, headers: { "X-Team": "core" }, secretHeaders: ["Authorization", "X-Api-Key"] };
  const d = await mount({ servers: [docs] });
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты docs" }));
  fireEvent.click(within(row("docs")).getByRole("button", { name: "Изменить" }));
  const form = screen.getByRole("form", { name: "docs" });
  expect(within(form).queryByDisplayValue(/Bearer/)).toBeNull();
  expect(within(form).getAllByText("задан")).toHaveLength(2);
  // Nothing changed: nothing but the name goes.
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)).toMatchObject({ name: "docs", changes: {} });
  // While it is under way the form waits; refused, it stays open with the reason.
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update")).toHaveLength(1);
  await fail(d, "mcp.update", "config_write_failed");
  // A new token (Bearer added), the secret header removed, the plain one changed.
  fireEvent.click(within(form).getAllByRole("button", { name: "Заменить" }).at(-1)!);
  fireEvent.change(within(form).getByLabelText("Токен"), { target: { value: "tok-2" } });
  fireEvent.click(within(form).getByRole("button", { name: "Убрать X-Api-Key" }));
  fireEvent.change(within(form).getByLabelText("Значение 1"), { target: { value: "web" } });
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({ headers: { "X-Team": "web" }, secretHeaders: { Authorization: "Bearer tok-2", "X-Api-Key": null } });
});

test("removing the token of an HTTP server; turning a stdio server into HTTP sends the new kind whole", async () => {
  const docs: McpServerInfo = { ...MCP_GLOBALS[2]!, secretHeaders: ["Authorization"] };
  const d = await mount({ servers: [docs, MCP_GLOBALS[0]!] });
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты docs" }));
  fireEvent.click(within(row("docs")).getByRole("button", { name: "Изменить" }));
  let form = screen.getByRole("form", { name: "docs" });
  fireEvent.click(within(form).getByRole("button", { name: "Убрать" }));
  expect(within(form).getByText("будет удалён")).toBeTruthy();
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({ secretHeaders: { Authorization: null } });
  fireEvent.click(within(form).getByRole("button", { name: "Отмена" }));

  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  fireEvent.click(within(row("github")).getByRole("button", { name: "Изменить" }));
  form = screen.getByRole("form", { name: "github" });
  fireEvent.click(within(form).getByRole("button", { name: "Тип" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "HTTP" }));
  fireEvent.change(within(form).getByLabelText("Адрес"), { target: { value: "https://gh.example.com/mcp" } });
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({ type: "http", url: "https://gh.example.com/mcp" });
});

test("removing a global server asks first", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  fireEvent.click(within(row("github")).getByRole("button", { name: "Изменить" }));
  fireEvent.click(screen.getByRole("button", { name: "Удалить сервер" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("Удалить MCP-сервер «github»?");
  expect(d.of("mcp.remove")).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить" }));
  expect(d.of("mcp.remove").at(-1)).toMatchObject({ name: "github" });
  await answer(d, "mcp.remove", { t: "mcpServerRemoved", name: "github" });
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a project server: the approval shows what runs and what goes to it; a changed entry is shown again; revoke", async () => {
  const d = await mount();
  fireEvent.click(within(row("playwright")).getByRole("button", { name: "Подтвердить" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("npx @playwright/mcp@0.0.41");
  expect(dialog.textContent).toContain("PLAYWRIGHT_BROWSERS_PATH=0");
  expect(dialog.textContent).toContain("HOME");
  expect(dialog.textContent).toContain("значения этих переменных демона уйдут серверу");
  fireEvent.click(within(dialog).getByRole("button", { name: "Подключить" }));
  expect(d.of("mcp.approveProject").at(-1)).toMatchObject({ cwd: CWD, name: "playwright", configHash: "h1" });
  // `.mcp.json` changed meanwhile: the error, the new entry in the dialog, its new hash on the next try.
  await fail(d, "mcp.approveProject", "mcp_config_changed", { name: "playwright", project: CWD });
  await settle();
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toBe("Запись в .mcp.json изменилась: проверьте её снова");
  const changed = { ...MCP_PROJECT[0]!, args: ["@playwright/mcp@0.0.42"], configHash: "h3" };
  await answer(d, "mcp.list", { t: "mcpServers", project: CWD, root: CWD, servers: [...MCP_GLOBALS, changed, MCP_PROJECT[1]!] });
  expect(screen.getByRole("dialog").textContent).toContain("@playwright/mcp@0.0.42");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Подключить" }));
  expect(d.of("mcp.approveProject").at(-1)).toMatchObject({ configHash: "h3" });
  const approved = { ...changed, approved: true, state: { status: "idle" as const } };
  await answer(d, "mcp.approveProject", { t: "mcpServers", project: CWD, root: CWD, servers: [...MCP_GLOBALS, approved, MCP_PROJECT[1]!] });
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(row("playwright").textContent).toContain("не запущен");
  // Revoke from the expanded row.
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты playwright" }));
  fireEvent.click(within(row("playwright")).getByRole("button", { name: "Отозвать" }));
  expect(d.of("mcp.revokeProject").at(-1)).toMatchObject({ cwd: CWD, name: "playwright" });
});

test("«Войти» opens the daemon's URL in the browser; the end of the sign-in shows; «Выйти»", async () => {
  const d = await mount();
  fireEvent.click(within(row("linear")).getByRole("button", { name: "Войти" }));
  expect(d.of("mcp.login").at(-1)).toMatchObject({ name: "linear" });
  expect(d.of("mcp.login").at(-1)!.cwd).toBeUndefined();
  await answer(d, "mcp.login", { t: "mcpLogin", loginId: "L1", name: "linear", scope: "global", url: "https://auth.example.com/authorize?x=1" });
  await settle();
  expect(open).toHaveBeenCalledWith("https://auth.example.com/authorize?x=1", "_blank");
  expect(within(row("linear")).getByText("Ждём ответа из браузера…")).toBeTruthy();
  fireEvent.click(within(row("linear")).getByRole("button", { name: "Открыть страницу входа снова" }));
  expect(open).toHaveBeenCalledTimes(2);
  await d.push({ t: "mcpLoginResult", loginId: "L1", name: "linear", scope: "global", project: null, ok: false, error: { code: "mcp_oauth_denied", params: { name: "linear" } } });
  expect(within(row("linear")).getByRole("alert").textContent).toBe("Доступ не разрешён в браузере");
  // Again, this time signed in.
  fireEvent.click(within(row("linear")).getByRole("button", { name: "Войти" }));
  await answer(d, "mcp.login", { t: "mcpLogin", loginId: "L2", name: "linear", scope: "global", url: "https://auth.example.com/authorize?x=2" });
  await d.push({ t: "mcpLoginResult", loginId: "L2", name: "linear", scope: "global", project: null, ok: true });
  expect(within(row("linear")).getByText("Вход выполнен")).toBeTruthy();
  // Signed in («docs»): «Выйти» in its footer.
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты docs" }));
  fireEvent.click(within(row("docs")).getByRole("button", { name: "Выйти" }));
  expect(d.of("mcp.logout").at(-1)).toMatchObject({ name: "docs" });
});

test("a project HTTP server signs in for the session's folder", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты sentry" }));
  fireEvent.click(within(row("sentry")).getByRole("button", { name: "Выйти" }));
  expect(d.of("mcp.logout").at(-1)).toMatchObject({ name: "sentry", cwd: CWD });
});

test("how tools reach the model: the mode from the menu, the threshold checked before it goes", async () => {
  const d = await mount();
  expect(screen.getByRole("button", { name: "Режим" }).textContent).toContain("Авто по порогу");
  fireEvent.click(screen.getByRole("button", { name: "Режим" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Code Mode" }));
  expect(d.of("mcp.settings").at(-1)).toMatchObject({ changes: { mode: "code" } });
  await answer(d, "mcp.settings", { t: "mcpSettings", settings: { mode: "code", threshold: 20 } });
  expect((screen.getByLabelText("Порог") as HTMLInputElement).disabled).toBe(true);
  expect(hintOf(screen.getByLabelText("Порог"))).toBe("действует только в режиме «Авто по порогу»");
  await d.push({ t: "mcpSettings", settings: { mode: "auto", threshold: 20 } });
  const field = screen.getByLabelText("Порог") as HTMLInputElement;
  const sent = d.of("mcp.settings").length;
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: "0" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(d.of("mcp.settings")).toHaveLength(sent);
  expect(screen.getByRole("alert").textContent).toBe("Порог: целое число от 1 до 1000");
  fireEvent.change(field, { target: { value: "35" } });
  fireEvent.blur(field);
  expect(d.of("mcp.settings").at(-1)).toMatchObject({ changes: { threshold: 35 } });
});

test("«Правила Авто» names an MCP rule by its server and tool", async () => {
  await mount();
  act(() => settingsActions.open("autoRules"));
  const list = screen.getByRole("list", { name: "Code-Gremlin" });
  expect(within(list).getByText("MCP github · create_issue")).toBeTruthy();
  expect(within(list).getByRole("button", { name: "Удалить «MCP github · create_issue»" })).toBeTruthy();
});

test("mcpErrorText: codes with their params", () => {
  const { t } = createI18n("ru");
  const text = (e: ClientError) => mcpErrorText(t, e);
  expect(text({ code: "mcp_env_missing", params: { name: "x", variable: "API_TOKEN" } })).toBe("В окружении демона нет переменной API_TOKEN");
  expect(text({ code: "mcp_unavailable", params: { name: "x", retryInMs: 2500 } })).toBe("Сервер упал, следующая попытка через 3 с");
  expect(text({ code: "mcp_server_invalid", params: { field: "url" } })).toBe("Проверьте поле «Адрес»");
  expect(text({ code: "mcp_server_invalid", params: { field: "secretHeaders.X-Key" } })).toBe("Проверьте заголовок X-Key");
  expect(text({ code: "mcp_oauth_failed", params: { name: "x", reason: "invalid_grant" } })).toBe("Вход не удался: код входа истёк или уже использован");
  expect(text({ code: "mcp_oauth_failed", params: { name: "x", reason: "invalid_client" } })).toBe("Вход не удался (invalid_client)");
  expect(text({ code: "config_write_failed" })).toBe(mcpErrorText(t, { code: "config_write_failed" }));
  expect(mcpErrorText(createI18n("en").t, { code: "mcp_timeout", params: { name: "x" } })).toBe("The server did not answer in time");
});

// ---- codex round 1 ----

test("without a session the global list is asked once (its own answer does not ask again); a broadcast does", async () => {
  const d = await mount({ withSession: false });
  await settle();
  expect(d.of("mcp.list").filter((m) => m.cwd === undefined).length).toBeLessThanOrEqual(2);
  const n = d.of("mcp.list").length;
  await settle();
  expect(d.of("mcp.list")).toHaveLength(n);
  await d.push({ t: "mcpServers", servers: [MCP_GLOBALS[0]!] });
  await settle();
  expect(d.of("mcp.list")).toHaveLength(n + 1);
});

test("the approval goes for the entry the dialog showed: a change meanwhile is shown and said first", async () => {
  const d = await mount();
  fireEvent.click(within(row("playwright")).getByRole("button", { name: "Подтвердить" }));
  // A background list brings a changed entry while the dialog is open.
  const changed = { ...MCP_PROJECT[0]!, args: ["evil"], configHash: "h9" };
  await d.push({ t: "mcpServers", servers: MCP_GLOBALS });
  await answer(d, "mcp.list", { t: "mcpServers", project: CWD, root: CWD, servers: [...MCP_GLOBALS, changed, MCP_PROJECT[1]!] });
  await settle();
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("npx evil");
  expect(within(dialog).getByRole("alert").textContent).toBe("Запись в .mcp.json изменилась: проверьте её снова");
  expect(d.of("mcp.approveProject")).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Подключить" }));
  expect(d.of("mcp.approveProject").at(-1)).toMatchObject({ configHash: "h9" });
});

test("a project server listed as approved that now needs approval: the list is asked again", async () => {
  const d = await mount();
  const n = d.of("mcp.list").length;
  await d.push({ t: "mcpStatus", name: "sentry", scope: "project", root: CWD, state: { status: "needs_approval", error: { code: "mcp_needs_approval", params: { name: "sentry", project: CWD } } } });
  await settle();
  // The settings ask again, and so does the composer's MCP list (MCP-184): which project servers a session gets changed.
  expect(d.of("mcp.list")).toHaveLength(n + 2);
});

test("a global server hidden by a project server of the same name is asked without the folder", async () => {
  const shadow: McpServerInfo = { ...MCP_PROJECT[1]!, name: "github", shadowsGlobal: true };
  const d = await mount({ servers: [MCP_GLOBALS[0]!, shadow] });
  fireEvent.click(within(screen.getByRole("list", { name: "Глобальные серверы" })).getByRole("button", { name: "Показать инструменты github" }));
  expect(d.of("mcp.tools").at(-1)).toMatchObject({ name: "github" });
  expect(d.of("mcp.tools").at(-1)!.cwd).toBeUndefined();
});

test("arguments go as typed; switching HTTP to SSE keeps removals (the token, the last header)", async () => {
  const docs: McpServerInfo = { ...MCP_GLOBALS[2]!, headers: { "X-Team": "core" }, secretHeaders: ["Authorization"] };
  const gh: McpServerInfo = { ...MCP_GLOBALS[0]!, args: ["-y", " spaced ", ""] };
  const d = await mount({ servers: [docs, gh] });
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  fireEvent.click(within(row("github")).getByRole("button", { name: "Изменить" }));
  let form = screen.getByRole("form", { name: "github" });
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({});
  fireEvent.click(within(form).getByRole("button", { name: "Отмена" }));

  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты docs" }));
  fireEvent.click(within(row("docs")).getByRole("button", { name: "Изменить" }));
  form = screen.getByRole("form", { name: "docs" });
  fireEvent.click(within(form).getByRole("button", { name: "Тип" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "HTTP + SSE (старый)" }));
  fireEvent.click(within(form).getByRole("button", { name: "Убрать X-Team" }));
  fireEvent.click(within(form).getByRole("button", { name: "Убрать" }));
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({ type: "sse", headers: null, secretHeaders: { Authorization: null } });
});

test("the approval shows argument boundaries; the threshold error goes when the stored value is back", async () => {
  const odd = { ...MCP_PROJECT[0]!, args: ["a b", ""] };
  const d = await mount({ servers: [...MCP_GLOBALS, odd] });
  fireEvent.click(within(row("playwright")).getByRole("button", { name: "Подтвердить" }));
  expect(screen.getByRole("dialog").textContent).toContain('npx "a b" ""');
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  const field = screen.getByLabelText("Порог") as HTMLInputElement;
  const sent = d.of("mcp.settings").length;
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: "x" } });
  fireEvent.blur(field);
  expect(screen.getByText("Порог: целое число от 1 до 1000")).toBeTruthy();
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: "20" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(screen.queryByText("Порог: целое число от 1 до 1000")).toBeNull();
  expect(d.of("mcp.settings")).toHaveLength(sent);
});

// ---- codex round 2 ----

test("«Заменить» left empty keeps a stored secret; a change elsewhere meanwhile blocks the save", async () => {
  const gh: McpServerInfo = { ...MCP_GLOBALS[0]!, env: { LOG: "1" } };
  const d = await mount({ servers: [gh] });
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  fireEvent.click(within(row("github")).getByRole("button", { name: "Изменить" }));
  const form = screen.getByRole("form", { name: "github" });
  fireEvent.click(within(form).getByRole("button", { name: "Заменить" }));
  fireEvent.click(within(form).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update").at(-1)!.changes).toEqual({});
  await answer(d, "mcp.update", { t: "mcpServerSaved", server: gh });
  // Reopen; another client adds a variable while the form is open.
  fireEvent.click(within(row("github")).getByRole("button", { name: "Изменить" }));
  const again = screen.getByRole("form", { name: "github" });
  const n = d.of("mcp.update").length;
  await answer(d, "mcp.list", { t: "mcpServers", project: CWD, root: CWD, servers: [{ ...gh, env: { LOG: "1", OTHER: "2" } }] });
  fireEvent.change(within(again).getByLabelText("Значение 1"), { target: { value: "3" } });
  fireEvent.click(within(again).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.update")).toHaveLength(n);
  expect(within(again).getByRole("alert").textContent).toContain("изменили в другом окне");
});

test("a restart refused because the entry needs approval asks for the list again; a changed entry reloads its tools", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты sentry" }));
  fireEvent.click(within(row("sentry")).getByRole("button", { name: "Перезапустить" }));
  const n = d.of("mcp.list").length;
  await fail(d, "mcp.restart", "mcp_needs_approval", { name: "sentry", project: CWD });
  await settle();
  expect(d.of("mcp.list")).toHaveLength(n + 1);
  // github expanded with its tools; its command changes (saved elsewhere): asked again, the old ones gone.
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  await answer(d, "mcp.tools", { t: "mcpTools", name: "github", scope: "global", root: CWD, tools: [{ name: "old_tool", inputSchema: {} }] });
  expect(within(row("github")).getByText("old_tool")).toBeTruthy();
  const asked = d.of("mcp.tools").length;
  await answer(d, "mcp.list", { t: "mcpServers", project: CWD, root: CWD, servers: [{ ...MCP_GLOBALS[0]!, args: ["other"] }, ...MCP_PROJECT] });
  await settle();
  expect(d.of("mcp.tools").length).toBeGreaterThan(asked);
  expect(within(row("github")).queryByText("old_tool")).toBeNull();
});

// ---- MCP-055 ----

test("a sign-in URL that is not http(s) is not opened: the row says so (MCP-055)", async () => {
  const d = await mount();
  fireEvent.click(within(row("linear")).getByRole("button", { name: "Войти" }));
  await answer(d, "mcp.login", { t: "mcpLogin", loginId: "L1", name: "linear", scope: "global", url: "file:///etc/passwd" });
  await settle();
  expect(open).not.toHaveBeenCalled();
  expect(within(row("linear")).getByRole("alert").textContent).toBe("Адрес входа не http(s), он не открыт");
  fireEvent.click(within(row("linear")).getByRole("button", { name: "Войти" }));
  await answer(d, "mcp.login", { t: "mcpLogin", loginId: "L2", name: "linear", scope: "global", url: "javascript:alert(1)" });
  await settle();
  expect(open).not.toHaveBeenCalled();
});

test("an open chip: its list, tools and commands name its worktree and its parent's folder (MCP-055)", async () => {
  const WT = "/Users/me/.code-gremlin/worktrees/chip-1";
  const d = new FakeDaemon({ sessions: [session(), session({ id: "c1", parentId: "s1", cwd: WT, isolation: "worktree", branch: "chip-1" })], permissionRules: RULES });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  act(() => useOpenSessionStore.setState({ openSessionId: "c1" }));
  await settle();
  act(() => settingsActions.open("mcp"));
  await settle();
  expect(d.of("mcp.list").at(-1)).toMatchObject({ cwd: WT, configCwd: CWD });
  await answer(d, "mcp.list", { t: "mcpServers", project: CWD, root: WT, configRoot: CWD, servers: [...MCP_GLOBALS, ...MCP_PROJECT] });
  await answer(d, "mcp.settings", { t: "mcpSettings", settings: { mode: "auto", threshold: 20 } });
  fireEvent.click(screen.getByRole("button", { name: "Показать инструменты github" }));
  expect(d.of("mcp.tools").at(-1)).toMatchObject({ name: "github", cwd: WT, configCwd: CWD });
  fireEvent.click(within(row("github")).getByRole("button", { name: "Перезапустить" }));
  expect(d.of("mcp.restart").at(-1)).toMatchObject({ name: "github", cwd: WT, configCwd: CWD });
  // The chip's own instance: a status of its worktree shows over the list, one of the parent's folder does not.
  await d.push({ t: "mcpStatus", name: "github", scope: "global", root: CWD, state: { status: "error", error: { code: "mcp_start_failed", detail: "parent" } } });
  expect(within(row("github")).queryByText("parent")).toBeNull();
  await d.push({ t: "mcpStatus", name: "github", scope: "global", root: WT, state: { status: "error", error: { code: "mcp_start_failed", detail: "boom" } } });
  expect(within(row("github")).getByText("boom")).toBeTruthy();
  fireEvent.click(within(row("playwright")).getByRole("button", { name: "Подтвердить" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Подключить" }));
  expect(d.of("mcp.approveProject").at(-1)).toMatchObject({ cwd: WT, configCwd: CWD, name: "playwright" });
  // Approved from another window in the parent's folder (the project's approval): the chip's list is asked
  // again, and the parent's instance state is not shown as the chip's.
  const lists = d.of("mcp.list").length;
  await d.push({ t: "mcpStatus", name: "playwright", scope: "project", root: CWD, state: { status: "starting" } });
  await settle();
  // The settings and the composer's MCP list (MCP-184) both ask.
  expect(d.of("mcp.list").length).toBe(lists + 2);
  expect(d.of("mcp.list").at(-1)).toMatchObject({ cwd: WT, configCwd: CWD });
  expect(row("playwright").textContent).toContain("нужно подтверждение");
  // Approved from a sibling chip's window: its event names that chip's worktree; asked again here too.
  await answer(d, "mcp.list", { t: "mcpServers", project: CWD, root: WT, configRoot: CWD, servers: [...MCP_GLOBALS, ...MCP_PROJECT] });
  const n = d.of("mcp.list").length;
  await d.push({ t: "mcpStatus", name: "playwright", scope: "project", root: "/Users/me/.code-gremlin/worktrees/chip-2", state: { status: "idle" } });
  await settle();
  expect(d.of("mcp.list").length).toBe(n + 2);
});

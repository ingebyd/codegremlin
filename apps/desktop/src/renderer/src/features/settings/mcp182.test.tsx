// MCP-182: «Редактировать JSON» next to «Добавить сервер». The daemon's text in an editor; a pasted README config
// saved after a check; an error names its line, which is selected; a removal (also a rename) is confirmed first;
// placeholders of stored secrets go back as they are; connectors are named in a note; an older daemon has no button.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { McpServerInfo, ServerMessage } from "@code-gremlin/client";
import type { AgentApi } from "../../../../shared/api";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { resetConnectionsUi } from "./connections/connected";
import { resetConnectorsUi } from "./connectors/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { lineRange } from "./mcp/McpJsonDialog";
import { resetMcpUi } from "./mcp/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

const fs: McpServerInfo = { name: "fs", scope: "global", transport: "stdio", command: "npx", args: ["fs"], env: {}, secretEnv: ["TOKEN"], state: { status: "idle" } };

const TEXT = `{
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["fs"],
      "env": {
        "TOKEN": "<secret:fs/TOKEN>"
      }
    }
  }
}
`;

const README = `{
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["fs"],
      "env": { "TOKEN": "<secret:fs/TOKEN>" }
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "fake-token" },
      "projects": ["/Users/me/dev/site"]
    }
  }
}`;

beforeEach(() => {
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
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

async function mount(protocolVersion?: number) {
  const d = new FakeDaemon({ sessions: [], ...(protocolVersion !== undefined ? { protocolVersion } : {}) });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "mcpServers", servers: [fs] } as ServerMessage);
  await answer(d, "connectors.list", { t: "connectors", connectors: [] });
  await settle();
  act(() => settingsActions.open("mcp"));
  await settle();
  await answer(d, "mcp.list", { t: "mcpServers", servers: [fs] });
  await answer(d, "mcp.settings", { t: "mcpSettings", settings: { mode: "auto", threshold: 20 } });
  return d;
}

async function openEditor(d: FakeDaemon, connectors: string[] = []) {
  fireEvent.click(screen.getByRole("button", { name: "Редактировать JSON" }));
  const dialog = screen.getByRole("dialog", { name: "MCP-серверы в JSON" });
  expect(within(dialog).getByText("Загружаем…")).toBeTruthy();
  await answer(d, "mcp.json", { t: "mcpJson", text: TEXT, version: "v1", connectors });
  return { dialog, editor: within(dialog).getByRole("textbox", { name: "JSON MCP-серверов" }) as HTMLTextAreaElement };
}

test("a pasted README config: checked, then saved with the placeholder as it was; the editor closes", async () => {
  const d = await mount();
  const { dialog, editor } = await openEditor(d);
  expect(editor.value).toBe(TEXT);
  expect(within(dialog).getByText(/Сохранённые секреты показаны заглушками/)).toBeTruthy();
  fireEvent.change(editor, { target: { value: README } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  expect(d.of("mcp.saveJson").at(-1)).toMatchObject({ text: README, version: "v1", dryRun: true });
  // Frozen while the check runs: what is saved is the text checked (codex round 1).
  expect(editor.readOnly).toBe(true);
  // Not closed while a save runs (codex round 2).
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(screen.getByRole("dialog", { name: "MCP-серверы в JSON" })).toBeTruthy();
  await answer(d, "mcp.saveJson", { t: "mcpJsonSaved", dryRun: true, added: ["github"], changed: [], removed: [] });
  // No removal: saved at once, the same text and version.
  const sent = d.of("mcp.saveJson").at(-1)!;
  expect(sent).toMatchObject({ text: README, version: "v1" });
  expect(sent.dryRun).toBeUndefined();
  expect(sent.text).toContain('"TOKEN": "<secret:fs/TOKEN>"');
  const lists = d.of("mcp.list").length;
  await answer(d, "mcp.saveJson", { t: "mcpJsonSaved", added: ["github"], changed: [], removed: [] });
  expect(screen.queryByRole("dialog", { name: "MCP-серверы в JSON" })).toBeNull();
  expect(d.of("mcp.list").length).toBe(lists + 1);
});

test("an error names its line, which is selected; editing clears it", async () => {
  const d = await mount();
  const { dialog, editor } = await openEditor(d);
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.saveJson", { t: "error", code: "mcp_json_invalid", params: { line: 3, column: 5, reason: "syntax", token: '"' } });
  expect(within(dialog).getByRole("alert").textContent).toBe("Строка 3, столбец 5: неожиданный символ «\"». Проверьте запятые, кавычки и скобки");
  expect(editor.getAttribute("aria-invalid")).toBe("true");
  expect([editor.selectionStart, editor.selectionEnd]).toEqual(lineRange(TEXT, 3));
  expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe('    "fs": {');
  fireEvent.change(editor, { target: { value: `${TEXT} ` } });
  expect(within(dialog).queryByRole("alert")).toBeNull();

  // Reasons with a server and a field.
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.saveJson", { t: "error", code: "mcp_json_invalid", params: { line: 4, column: 7, reason: "field", name: "fs", field: "projects" } });
  expect(within(dialog).getByRole("alert").textContent).toBe("Строка 4, сервер «fs»: в projects нужны полные пути папок, хотя бы один; без поля сервер глобальный");
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.saveJson", { t: "error", code: "mcp_json_invalid", params: { line: 7, column: 9, reason: "secret", name: "fs", field: "env.TOKEN" } });
  expect(within(dialog).getByRole("alert").textContent).toContain("Строка 7: заглушка в «env.TOKEN» не указывает на сохранённый секрет");
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.saveJson", { t: "error", code: "mcp_json_stale" });
  expect(within(dialog).getByRole("alert").textContent).toContain("Серверы изменились в другом месте");
});

test("a rename removes the old name: confirmed before saving; «Назад» edits again", async () => {
  const d = await mount();
  const { dialog, editor } = await openEditor(d);
  const renamed = TEXT.replace('"fs":', '"files":');
  fireEvent.change(editor, { target: { value: renamed } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.saveJson", { t: "mcpJsonSaved", dryRun: true, added: ["files"], changed: [], removed: ["fs"] });
  expect(d.of("mcp.saveJson")).toHaveLength(1);
  expect(within(dialog).getByRole("alert").textContent).toBe("Сервер fs удалится вместе с сохранёнными секретами");
  fireEvent.click(within(dialog).getByRole("button", { name: "Назад" }));
  expect(within(dialog).queryByRole("alert")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await answer(d, "mcp.saveJson", { t: "mcpJsonSaved", dryRun: true, added: ["files"], changed: [], removed: ["fs"] });
  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить и сохранить" }));
  const sent = d.of("mcp.saveJson").at(-1)!;
  expect(sent).toMatchObject({ text: renamed, version: "v1" });
  expect(sent.dryRun).toBeUndefined();
  await answer(d, "mcp.saveJson", { t: "mcpJsonSaved", added: ["files"], changed: [], removed: ["fs"] });
  expect(screen.queryByRole("dialog", { name: "MCP-серверы в JSON" })).toBeNull();
});

test("connectors left out are named; cancel closes without saving", async () => {
  const d = await mount();
  const { dialog } = await openEditor(d, ["github"]);
  expect(within(dialog).getByText("Коннектор github здесь не показан: его настраивают в разделе «Коннекторы»")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(d.of("mcp.saveJson")).toHaveLength(0);
});

test("a daemon before protocol 45 has no «Редактировать JSON»", async () => {
  await mount(44);
  expect(screen.getByRole("button", { name: "Добавить сервер" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Редактировать JSON" })).toBeNull();
});

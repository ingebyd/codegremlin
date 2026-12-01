// LINK-108: when GitHub's code comes, it is copied and GitHub's page opens in the browser by themselves (as Linear's
// sign-in opens), the card says so (or that the code is to be copied by the button when the system refused); the
// buttons do both again. The two buttons are the settings' regular and main sm buttons, the code's box is as tall
// as they are, and the explanation wraps.
import { readFileSync } from "node:fs";
import { join } from "node:path";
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


const css = readFileSync(join(import.meta.dirname, "connectors/Connectors.module.css"), "utf8");
const buttonCss = readFileSync(join(import.meta.dirname, "../../ui/Button.module.css"), "utf8");
const rule = (text: string, sel: string) => {
  const m = text.match(new RegExp(`(?:^|\\n)\\.${sel} \\{([^}]*)\\}`));
  if (!m) throw new Error(`no rule .${sel}`);
  return m[1];
};

test("the code comes: copied first, then GitHub's page opens; the card says both", async () => {
  const order: string[] = [];
  writeText.mockImplementation((x: string) => (order.push(`copy ${x}`), Promise.resolve()));
  open.mockImplementation((x: string) => void order.push(`open ${x}`));
  const d = await mount();
  await connectGithub(d, "A1");
  expect(order).toEqual(["copy WDJB-MJHT", `open ${PAGE}`]);
  expect(open).toHaveBeenCalledWith(PAGE, "_blank");
  const gh = card("GitHub");
  expect(gh.textContent).toContain("Код скопирован, страница GitHub открыта в браузере: вставьте код и разрешите доступ");
  expect(within(gh).getByLabelText("Код для входа в GitHub").textContent).toBe("WDJB-MJHT");

  // The buttons do both again.
  fireEvent.click(within(gh).getByRole("button", { name: "Скопировать код" }));
  await settle();
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Открыть GitHub" }));
  expect(order).toEqual(["copy WDJB-MJHT", `open ${PAGE}`, "copy WDJB-MJHT", `open ${PAGE}`]);
});

test("a clipboard that refuses: the page still opens, the card says to copy the code by the button", async () => {
  writeText.mockImplementation(() => Promise.reject(new Error("denied")));
  const d = await mount();
  await connectGithub(d, "A2");
  expect(open).toHaveBeenCalledWith(PAGE, "_blank");
  const gh = card("GitHub");
  expect(gh.textContent).toContain("Страница GitHub открыта в браузере. Скопируйте код кнопкой, вставьте его там и разрешите доступ");
  expect(gh.textContent).not.toContain("Код скопирован");
});

test("no clipboard at all (or one that throws): the same words, the page opens", async () => {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: () => {
        throw new Error("no");
      },
    },
    configurable: true,
  });
  const d = await mount();
  await connectGithub(d, "A3");
  expect(open).toHaveBeenCalledWith(PAGE, "_blank");
  expect(card("GitHub").textContent).toContain("Скопируйте код кнопкой");
});

test("English words", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "mcpServers", servers: [] } as ServerMessage);
  await answer(d, "connectors.list", { t: "connectors", connectors: [GITHUB, LINEAR] });
  act(() => settingsActions.open("connectors"));
  await settle();
  fireEvent.click(within(card("GitHub")).getByRole("button", { name: "Connect" }));
  await answer(d, "connectors.connect", { t: "connectorLogin", id: "github", loginId: "A4", url: PAGE, device: { userCode: "WDJB-MJHT", verificationUri: PAGE, expiresAt: Date.now() + 900_000 } });
  expect(card("GitHub").textContent).toContain("The code is copied and the GitHub page is open in the browser: paste the code and allow access");
});

test("the two buttons: the settings' sm regular and main buttons; the code's box as tall as they are; the explanation wraps", async () => {
  const d = await mount();
  await connectGithub(d, "A5");
  const gh = card("GitHub");
  const copy = within(gh).getByRole("button", { name: "Скопировать код" });
  const openBtn = within(gh).getByRole("button", { name: "Открыть GitHub" });
  // The same classes but the variant: the size and the base are shared.
  const cls = (el: HTMLElement) => [...el.classList].filter((x) => x !== "primary" && x !== "secondary").sort();
  expect(cls(copy)).toEqual(["button", "sm"]);
  expect(cls(openBtn)).toEqual(cls(copy));
  expect(copy.classList.contains("secondary")).toBe(true);
  expect(openBtn.classList.contains("primary")).toBe(true);
  // As the settings' forms: «Отмена» regular, the main action primary, both sm (McpServerForm, ConnectionForm).
  expect(rule(buttonCss, "sm")).toContain("--h: 28px");

  const code = within(gh).getByLabelText("Код для входа в GitHub");
  expect(code.dataset.stroke).toBe("line-strong");
  const box = rule(css, "deviceCode");
  expect(box).toContain("height: 28px");
  expect(box).toContain("border-radius: 7px");
  expect(box).toContain("--stroke-r: 7px");
  expect(rule(css, "deviceLine")).toContain("align-items: center");

  const hint = within(gh).getByText(/Код скопирован/);
  expect(hint.classList.contains("deviceHint")).toBe(true);
  const wrap = rule(css, "deviceHint");
  expect(wrap).toContain("white-space: normal");
  expect(wrap).toContain("overflow-wrap: anywhere");
  expect(wrap).not.toMatch(/nowrap|ellipsis|overflow: hidden/);
});

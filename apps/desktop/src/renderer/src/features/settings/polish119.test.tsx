// POLISH-119: «Правила Авто» compact: chips, the field on top, tabs with counts, built-in rules muted,
// «Вернуть по умолчанию» with a confirmation.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { PermissionRulesState, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { resetConnectionsUi } from "./connections/connected";
import { defaultsActions } from "./defaults/defaultsStore";
import { settingsActions, useSettingsStore } from "./settingsStore";

const RULES: PermissionRulesState = {
  defaultMode: "auto",
  auto: {
    allow: ["ls", "git status", "node gen.js"],
    deny: ["rm -rf", "git push"],
    defaults: { allow: ["ls", "git status", "cat"], deny: ["rm -rf", "git push"] },
  },
  projects: [],
};

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  defaultsActions.load(undefined);
  resetConnectionsUi();
});
afterEach(cleanup);

async function mount(rules: PermissionRulesState = RULES) {
  const d = new FakeDaemon({ permissionRules: rules });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  act(() => settingsActions.open("autoRules"));
  return d;
}

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}

const chips = (name: string) => within(screen.getByRole("list", { name })).getAllByRole("listitem");

test("tabs with counts switch the lists; the default mode stays on top", async () => {
  await mount();
  const tabs = screen.getAllByRole("tab");
  expect(tabs.map((x) => x.textContent)).toEqual(["Разрешено без вопросов3", "Всегда спрашивать2"]);
  expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText("Режим по умолчанию")).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Всегда спрашивать" })).toBeNull();
  fireEvent.click(tabs[1]!);
  expect(chips("Всегда спрашивать").map((x) => x.textContent)).toEqual(["rm -rf", "git push"]);
  expect(screen.queryByRole("list", { name: "Разрешено без вопросов" })).toBeNull();
  // The inactive panel is hidden by the stylesheet too (its flex must not override `hidden`).
  const css = readFileSync(join(__dirname, "autoRules/AutoRules.module.css"), "utf8");
  expect(css).toMatch(/\.panel\[hidden\]\s*\{\s*display: none;/);
  expect(document.getElementById("auto-rules-panel-allow")!.hidden).toBe(true);
  // Arrow keys move between the tabs.
  fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });
  expect(screen.getByRole("tab", { name: /Разрешено/ }).getAttribute("aria-selected")).toBe("true");
});

test("commands are chips with a remove cross; built-in ones are told apart from the user's", async () => {
  const d = await mount();
  const items = chips("Разрешено без вопросов");
  expect(items.map((x) => x.textContent)).toEqual(["ls", "git status", "node gen.js"]);
  expect(items.map((x) => x.getAttribute("data-builtin"))).toEqual(["true", "true", "false"]);
  // The full command on hover (a long one is cut short on the chip).
  expect(items[0]!.getAttribute("title")).toBe("ls · Встроенное правило");
  expect(items[2]!.getAttribute("title")).toBe("node gen.js");
  expect(items[0]!.className).not.toBe(items[2]!.className);
  expect(within(screen.getByRole("tabpanel")).getByText(/Приглушённые плашки - встроенные/)).toBeTruthy();
  fireEvent.click(within(items[2]!).getByRole("button", { name: "Удалить «node gen.js»" }));
  expect(d.of("permissions.removeAutoRule").at(-1)).toMatchObject({ list: "allow", pattern: "node gen.js" });
  await answer(d, "permissions.removeAutoRule", { t: "permissionRules", rules: { ...RULES, auto: { ...RULES.auto, allow: ["ls", "git status"] } } });
  await settle();
  expect(chips("Разрешено без вопросов").map((x) => x.textContent)).toEqual(["ls", "git status"]);
  expect(screen.getByRole("tab", { name: /Разрешено/ }).textContent).toBe("Разрешено без вопросов2");
});

test("Enter adds a command; an empty line and a duplicate are refused under the field", async () => {
  const d = await mount();
  const field = screen.getByLabelText("Добавить разрешённую команду");
  fireEvent.submit(field.closest("form")!);
  expect(screen.getByRole("alert").textContent).toBe("Введите команду");
  fireEvent.change(field, { target: { value: "  git   status " } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.submit(field.closest("form")!);
  expect(screen.getByRole("alert").textContent).toBe("Эта команда уже в списке");
  expect(d.of("permissions.addAutoRule")).toHaveLength(0);
  fireEvent.change(field, { target: { value: "make check" } });
  fireEvent.submit(field.closest("form")!);
  expect(d.of("permissions.addAutoRule").at(-1)).toMatchObject({ list: "allow", pattern: "make check" });
  await answer(d, "permissions.addAutoRule", { t: "permissionRules", rules: { ...RULES, auto: { ...RULES.auto, allow: [...RULES.auto.allow, "make check"] } } });
  await settle();
  expect(chips("Разрешено без вопросов").at(-1)!.textContent).toBe("make check");
  expect((field as HTMLInputElement).value).toBe("");
  // The field is on the deny tab too, and adds there.
  fireEvent.click(screen.getByRole("tab", { name: /Всегда спрашивать/ }));
  const deny = screen.getByLabelText("Добавить опасную команду");
  fireEvent.change(deny, { target: { value: "make deploy" } });
  fireEvent.submit(deny.closest("form")!);
  expect(d.of("permissions.addAutoRule").at(-1)).toMatchObject({ list: "deny", pattern: "make deploy" });
});

test("«Вернуть по умолчанию» asks first, then resets only that list", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Вернуть по умолчанию" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("Вернуть «Разрешено без вопросов» по умолчанию?");
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(d.of("permissions.resetAutoRules")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Вернуть по умолчанию" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Вернуть" }));
  expect(d.of("permissions.resetAutoRules").at(-1)).toMatchObject({ list: "allow" });
  await answer(d, "permissions.resetAutoRules", { t: "permissionRules", rules: { ...RULES, auto: { ...RULES.auto, allow: ["ls", "git status", "cat"] } } });
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(chips("Разрешено без вопросов").map((x) => x.getAttribute("data-builtin"))).toEqual(["true", "true", "true"]);
  // Still offered at the defaults: the list may hold them only in memory after a failed save.
  expect((screen.getByRole("button", { name: "Вернуть по умолчанию" }) as HTMLButtonElement).disabled).toBe(false);
});

test("a failed reset keeps the dialog with the error", async () => {
  const d = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Вернуть по умолчанию" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Вернуть" }));
  await answer(d, "permissions.resetAutoRules", { t: "error", code: "config_write_failed", params: {} });
  // The daemon holds the reset in memory and broadcasts it before the save fails.
  await d.push({ t: "permissionRules", rules: { ...RULES, auto: { ...RULES.auto, allow: ["ls", "git status", "cat"] } } });
  await settle();
  expect(within(screen.getByRole("dialog")).getByRole("alert")).toBeTruthy();
  // The add field is not marked by the reset's error.
  expect(screen.getByLabelText("Добавить разрешённую команду").closest("[data-invalid]")).toBeNull();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Отмена" }));
  // The dialog closed: the error stays under the list.
  expect(within(screen.getByRole("tabpanel")).getByRole("alert")).toBeTruthy();
  // Not saved: the reset can be sent again, though the list now equals the defaults.
  expect((screen.getByRole("button", { name: "Вернуть по умолчанию" }) as HTMLButtonElement).disabled).toBe(false);
});

test("an add that was not saved can be sent again despite the duplicate check", async () => {
  const d = await mount();
  const field = screen.getByLabelText("Добавить разрешённую команду");
  fireEvent.change(field, { target: { value: "make check" } });
  fireEvent.submit(field.closest("form")!);
  await answer(d, "permissions.addAutoRule", { t: "error", code: "config_write_failed", params: {} });
  await d.push({ t: "permissionRules", rules: { ...RULES, auto: { ...RULES.auto, allow: [...RULES.auto.allow, "make check"] } } });
  await settle();
  fireEvent.submit(field.closest("form")!);
  expect(d.of("permissions.addAutoRule")).toHaveLength(2);
});

test("a draft in one tab survives a look at the other", async () => {
  await mount();
  fireEvent.change(screen.getByLabelText("Добавить разрешённую команду"), { target: { value: "make ch" } });
  fireEvent.click(screen.getByRole("tab", { name: /Всегда спрашивать/ }));
  fireEvent.click(screen.getByRole("tab", { name: /Разрешено/ }));
  expect((screen.getByLabelText("Добавить разрешённую команду") as HTMLInputElement).value).toBe("make ch");
});

test("a daemon before protocol 19: no built-in marks and no reset", async () => {
  await mount({ ...RULES, auto: { allow: RULES.auto.allow, deny: RULES.auto.deny } });
  expect(chips("Разрешено без вопросов").map((x) => x.getAttribute("data-builtin"))).toEqual([null, null, null]);
  expect(screen.queryByRole("button", { name: "Вернуть по умолчанию" })).toBeNull();
  expect(screen.queryByText(/Приглушённые плашки/)).toBeNull();
});

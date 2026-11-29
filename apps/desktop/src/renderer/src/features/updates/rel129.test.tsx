// REL-129: the update badge at the right of «Настройки» in the sidebar and «Обновления» in «Общие», in both
// languages; the store follows main and opens «Общие» when an install is refused.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentApi, UpdateState, UpdatesApi } from "../../../../shared/api";
import { createI18n } from "@/i18n";
import { GeneralSection, UpdatesBlock, type UpdatesBlockProps } from "@/features/settings/sections";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { updateActions, useUpdateStore } from "./updateStore";

const ui = (lang: "ru" | "en", node: React.ReactNode) => <I18nextProvider i18n={createI18n(lang)}>{node}</I18nextProvider>;

afterEach(() => {
  cleanup();
  delete (window as { agent?: AgentApi }).agent;
  useUpdateStore.setState({ update: { state: "disabled" }, auto: true });
  settingsActions.close();
});

describe("the badge in the sidebar", () => {
  test("no badge without a downloaded update", () => {
    const { container } = render(ui("ru", <Sidebar />));
    expect(container.querySelector("[data-update-badge]")).toBeNull();
    expect(screen.getByText("Настройки")).toBeTruthy();
  });

  test("at the right of «Настройки»: a tooltip on hover, a click installs", () => {
    const onInstall = vi.fn();
    const onOpenSettings = vi.fn();
    const { container } = render(ui("ru", <Sidebar update={{ version: "0.3.0", onInstall }} onOpenSettings={onOpenSettings} />));
    const badge = screen.getByRole("button", { name: "Обновить до 0.3.0 и перезапустить" });
    // In the same row as «Настройки», after it.
    const row = badge.parentElement!;
    expect(row.firstElementChild!.textContent).toBe("Настройки");
    expect(row.lastElementChild).toBe(badge);
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    fireEvent.pointerEnter(badge);
    expect(screen.getByRole("tooltip").textContent).toBe("Обновить до 0.3.0 и перезапустить");
    fireEvent.pointerLeave(badge);
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    fireEvent.click(badge);
    expect(onInstall).toHaveBeenCalledTimes(1);
    // The badge is its own button: «Настройки» does not open.
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  test("English", () => {
    render(ui("en", <Sidebar update={{ version: "0.3.0", onInstall: () => {} }} />));
    const badge = screen.getByRole("button", { name: "Update to 0.3.0 and restart" });
    fireEvent.focus(badge);
    expect(screen.getByRole("tooltip").textContent).toBe("Update to 0.3.0 and restart");
  });
});

function block(lang: "ru" | "en", update: UpdateState, over: Partial<UpdatesBlockProps> = {}) {
  const props: UpdatesBlockProps = { version: "0.2.0", update, auto: true, onAuto: vi.fn(), onCheck: vi.fn(), onInstall: vi.fn(), ...over };
  const r = render(ui(lang, <UpdatesBlock {...props} />));
  const status = () => r.container.querySelector("[data-update-status]")!.textContent;
  return { ...r, props, status };
}

describe("«Обновления» in «Общие»", () => {
  test("version, state, «Проверить обновления», «Проверять автоматически»", () => {
    const { props, status } = block("ru", { state: "idle", checkedAt: 1, latest: "0.2.0" });
    expect(screen.getByText("Обновления")).toBeTruthy();
    expect(screen.getByText("0.2.0")).toBeTruthy();
    expect(status()).toBe("Установлена последняя версия (0.2.0)");
    fireEvent.click(screen.getByRole("button", { name: "Проверить обновления" }));
    expect(props.onCheck).toHaveBeenCalled();
    const sw = screen.getByRole("switch", { name: "Проверять автоматически" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    expect(props.onAuto).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("button", { name: "Обновить и перезапустить" })).toBeNull();
  });

  test("every state reads in Russian and English", () => {
    const cases: [UpdateState, string, string][] = [
      [{ state: "idle" }, "Ещё не проверялось", "Not checked yet"],
      [{ state: "checking" }, "Проверка…", "Checking…"],
      [{ state: "downloading", version: "0.3.0", received: 50, total: 200 }, "Загрузка 0.3.0: 25%", "Downloading 0.3.0: 25%"],
      [{ state: "ready", version: "0.3.0" }, "Версия 0.3.0 скачана и готова к установке", "Version 0.3.0 is downloaded and ready to install"],
      [{ state: "installing", version: "0.3.0" }, "Установка 0.3.0…", "Installing 0.3.0…"],
      [{ state: "error", code: "checksum_mismatch" }, "Скачанный архив не совпал с контрольной суммой, обновление отклонено", "The downloaded archive does not match its checksum, the update was rejected"],
      [{ state: "error", code: "dmg" }, "Приложение запущено из образа диска. Перенесите Code Gremlin в «Программы» и откройте оттуда", "The app runs from a disk image. Move Code Gremlin to Applications and open it from there"],
      [{ state: "error", code: "no_archive", detail: "0.4.0" }, "В выпуске 0.4.0 нет сборки для этого Mac", "Release 0.4.0 has no build for this Mac"],
    ];
    for (const [state, ru, en] of cases) {
      expect(block("ru", state).status()).toBe(ru);
      cleanup();
      expect(block("en", state).status()).toBe(en);
      cleanup();
    }
  });

  test("checking is not offered while busy; a ready update has «Обновить и перезапустить»", () => {
    block("ru", { state: "downloading", version: "0.3.0", received: 0, total: 0 });
    expect((screen.getByRole("button", { name: "Проверить обновления" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const { props } = block("ru", { state: "ready", version: "0.3.0" });
    fireEvent.click(screen.getByRole("button", { name: "Обновить и перезапустить" }));
    expect(props.onInstall).toHaveBeenCalled();
  });

  test("a dev run: «Обновления недоступны в dev-сборке», no controls", () => {
    const { status } = block("ru", { state: "disabled" });
    expect(status()).toBe("Обновления недоступны в dev-сборке");
    expect(screen.queryByRole("button", { name: "Проверить обновления" })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    cleanup();
    expect(block("en", { state: "disabled" }).status()).toBe("Updates are not available in a dev build");
  });

  test("in «Общие» the version moves into the block", () => {
    render(
      ui(
        "ru",
        <GeneralSection
          version="0.2.0"
          language="system"
          systemLanguage="ru"
          onLanguage={() => {}}
          updates={{ update: { state: "disabled" }, auto: true, onAuto: () => {}, onCheck: () => {}, onInstall: () => {} }}
        />,
      ),
    );
    expect(screen.getAllByText("Версия")).toHaveLength(1);
    expect(document.querySelector("#updates")!.textContent).toContain("0.2.0");
  });
});

test("the window without a daemon shows the badge too", async () => {
  const { MainWindow } = await import("@/app/MainWindow");
  useUpdateStore.setState({ update: { state: "ready", version: "0.3.0" } });
  render(ui("ru", <MainWindow failure={{ state: "failed", code: "spawn_failed" }} />));
  expect(screen.getByRole("button", { name: "Обновить до 0.3.0 и перезапустить" })).toBeTruthy();
});

describe("the store", () => {
  function fakeUpdates(state: UpdateState, install: UpdatesApi["install"]) {
    let listener: ((s: UpdateState) => void) | null = null;
    const saved: unknown[] = [];
    const updates: UpdatesApi = {
      state: async () => state,
      check: async () => ({ state: "checking" }),
      install,
      onState: (l) => {
        listener = l;
        return () => (listener = null);
      },
    };
    (window as { agent?: Partial<AgentApi> }).agent = { updates, prefs: { load: async () => ({}), save: (p) => saved.push(p) } };
    return { push: (s: UpdateState) => listener?.(s), saved, listening: () => listener !== null };
  }

  test("follows main's state; the auto choice goes to the prefs", async () => {
    const f = fakeUpdates({ state: "idle" }, async () => ({ ok: true }));
    let stop = () => {};
    await act(async () => {
      stop = updateActions.follow();
    });
    expect(useUpdateStore.getState().update).toEqual({ state: "idle" });
    act(() => f.push({ state: "ready", version: "0.3.0" }));
    expect(useUpdateStore.getState().update).toEqual({ state: "ready", version: "0.3.0" });
    stop();
    expect(f.listening()).toBe(false);
    updateActions.setAuto(false);
    expect(f.saved).toEqual([{ autoUpdate: false }]);
    updateActions.loadAuto(undefined);
    expect(useUpdateStore.getState().auto).toBe(true);
  });

  test("an install main refuses opens «Общие», where the reason is", async () => {
    const asked: string[] = [];
    fakeUpdates({ state: "ready", version: "0.3.0" }, async (v) => (asked.push(v), { ok: false, code: "not_writable" }));
    await updateActions.install("0.3.0");
    expect(asked).toEqual(["0.3.0"]);
    expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "general" });
  });
});

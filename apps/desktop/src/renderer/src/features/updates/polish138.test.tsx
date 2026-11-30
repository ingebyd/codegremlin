// POLISH-138: the app's version at the right of «Настройки» while no update is ready; the update badge in its
// place when one is; the version comes from `window.agent.appVersion`, as in «Обновления».
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentApi } from "../../../../shared/api";
import { createI18n } from "@/i18n";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { useAppVersion, useUpdateStore } from "./updateStore";

const ui = (node: React.ReactNode) => <I18nextProvider i18n={createI18n("ru")}>{node}</I18nextProvider>;

afterEach(() => {
  cleanup();
  delete (window as { agent?: Partial<AgentApi> }).agent;
  useUpdateStore.setState({ update: { state: "disabled" }, auto: true });
});

describe("the version in the «Настройки» row", () => {
  test("no update: the version as quiet text, a click on the row opens «Настройки»", () => {
    const onOpenSettings = vi.fn();
    const { container } = render(ui(<Sidebar appVersion={{ version: "0.4.0" }} onOpenSettings={onOpenSettings} />));
    const label = container.querySelector("[data-app-version]")!;
    expect(label.textContent).toBe("v0.4.0");
    expect(container.querySelector("[data-update-badge]")).toBeNull();
    // In the «Настройки» row, after the button.
    const row = label.parentElement!;
    expect(row.firstElementChild!.textContent).toBe("Настройки");
    expect(row.lastElementChild).toBe(label);
    // Not a control of its own.
    expect(screen.getAllByRole("button").some((b) => b.contains(label))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  test("a dev run is marked", () => {
    const { container } = render(ui(<Sidebar appVersion={{ version: "0.4.0", dev: true }} />));
    expect(container.querySelector("[data-app-version]")!.textContent).toBe("v0.4.0 dev");
  });

  test("an update is ready: the badge instead of the version, its tooltip names the new version", () => {
    const { container } = render(ui(<Sidebar appVersion={{ version: "0.4.0" }} update={{ version: "0.5.0", onInstall: () => {} }} />));
    expect(container.querySelector("[data-app-version]")).toBeNull();
    const badge = screen.getByRole("button", { name: "Обновить до 0.5.0 и перезапустить" });
    fireEvent.pointerEnter(badge);
    expect(screen.getByRole("tooltip").textContent).toBe("Обновить до 0.5.0 и перезапустить");
  });

  test("no version known (the stand, a browser): the row as before", () => {
    const { container } = render(ui(<Sidebar />));
    expect(container.querySelector("[data-app-version]")).toBeNull();
    expect(container.querySelector("[data-update-badge]")).toBeNull();
  });
});

describe("useAppVersion", () => {
  test("main's version, the same «Обновления» shows", () => {
    (window as { agent?: Partial<AgentApi> }).agent = { appVersion: "0.4.0" };
    const { result } = renderHook(() => useAppVersion());
    expect(result.current?.version).toBe("0.4.0");
    // Vitest runs as Vite's dev mode, like `pnpm dev`.
    expect(result.current?.dev).toBe(true);
  });

  test("absent without window.agent or an empty version", () => {
    expect(renderHook(() => useAppVersion()).result.current).toBeUndefined();
    (window as { agent?: Partial<AgentApi> }).agent = { appVersion: "" };
    expect(renderHook(() => useAppVersion()).result.current).toBeUndefined();
  });
});

test("the window without a daemon: the version, then the badge once an update is ready", async () => {
  const { MainWindow } = await import("@/app/MainWindow");
  (window as { agent?: Partial<AgentApi> }).agent = { appVersion: "0.4.0" };
  const r = render(ui(<MainWindow failure={{ state: "failed", code: "spawn_failed" }} />));
  expect(r.container.querySelector("[data-app-version]")!.textContent).toBe("v0.4.0 dev");
  cleanup();
  useUpdateStore.setState({ update: { state: "ready", version: "0.5.0" } });
  const r2 = render(ui(<MainWindow failure={{ state: "failed", code: "spawn_failed" }} />));
  expect(r2.container.querySelector("[data-app-version]")).toBeNull();
  expect(screen.getByRole("button", { name: "Обновить до 0.5.0 и перезапустить" })).toBeTruthy();
});

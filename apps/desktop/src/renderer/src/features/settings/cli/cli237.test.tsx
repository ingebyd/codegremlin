// CLI-237: «Командная строка» of the settings: the dev-disabled state, install and remove, the installed path and
// version, the PATH note with the line for ~/.zshrc, a foreign gremlin, errors; Russian and English texts; the menu item.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentApi, CliCommandApi, CliCommandState } from "../../../../../shared/api";
import { createI18n } from "@/i18n";
import { cli237En, cli237Ru } from "@/i18n/locales/cli237";
import { SettingsSidebar } from "../SettingsSidebar";
import { CliView } from "./CliView";
import { ConnectedCli } from "./connected";

afterEach(() => {
  cleanup();
  delete window.agent;
});

const ui = (node: ReactNode, lang: "ru" | "en" = "ru") => <I18nextProvider i18n={createI18n(lang)}>{node}</I18nextProvider>;
const noop = () => {};
const base = { path: "/Users/u/.local/bin/gremlin", binDir: "/Users/u/.local/bin", pathLine: 'export PATH="$HOME/.local/bin:$PATH"' };
const installed: CliCommandState = { state: "installed", ...base, onPath: true, version: "0.10.3", appPath: "/Applications/Code Gremlin.app", current: true };
const status = (c: HTMLElement) => c.querySelector("[data-cli-status]");

describe("CLI-237: the view", () => {
  test("dev run: the section is off with the reason, no path, no buttons", () => {
    const { container } = render(ui(<CliView state={{ state: "disabled", reason: "dev" }} onInstall={noop} onRemove={noop} />));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Командная строка");
    expect(status(container)?.textContent).toBe("Недоступно в dev-сборке: команда запускает демон из собранного приложения");
    expect(container.querySelector("[data-cli-path]")).toBeNull();
    expect(container.querySelector("[data-cli-path-note]")).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  test("absent and on PATH: «Не установлена», the path, «Установить команду»", () => {
    const onInstall = vi.fn();
    const { container } = render(ui(<CliView state={{ state: "absent", ...base, onPath: true }} onInstall={onInstall} onRemove={noop} />));
    expect(status(container)?.textContent).toBe("Не установлена");
    expect(container.querySelector("[data-cli-path]")?.textContent).toBe("/Users/u/.local/bin/gremlin");
    expect(container.querySelector("[data-cli-path-note]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Удалить команду" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Установить команду" }));
    expect(onInstall).toHaveBeenCalledOnce();
  });

  test("installed: path, version, app, «Переустановить» and «Удалить команду»", () => {
    const onRemove = vi.fn();
    const { container } = render(ui(<CliView state={installed} onInstall={noop} onRemove={onRemove} />));
    expect(status(container)?.textContent).toBe("Установлена");
    expect(screen.getByText("0.10.3")).toBeTruthy();
    expect(screen.getByText("/Applications/Code Gremlin.app")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Переустановить" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Удалить команду" }));
    expect(onRemove).toHaveBeenCalledOnce();
    expect(screen.getByText("Справка: gremlin --help; руководство для агентов: gremlin help agents")).toBeTruthy();
  });

  test("written by another copy or version: said so", () => {
    const { container } = render(ui(<CliView state={{ ...installed, current: false } as CliCommandState} onInstall={noop} onRemove={noop} />));
    expect(status(container)?.textContent).toBe("Установлена другой копией или версией приложения");
  });

  test("not on PATH: the note names the folder and shows the exact zsh line; unknown PATH: a softer note", () => {
    const { container, rerender } = render(ui(<CliView state={{ ...installed, onPath: false } as CliCommandState} onInstall={noop} onRemove={noop} />));
    const note = container.querySelector("[data-cli-path-note]");
    expect(note?.textContent).toContain("Папки /Users/u/.local/bin нет в PATH. Добавьте в ~/.zshrc строку");
    expect(note?.querySelector("pre")?.textContent).toBe('export PATH="$HOME/.local/bin:$PATH"');
    rerender(ui(<CliView state={{ state: "absent", ...base, onPath: null }} onInstall={noop} onRemove={noop} />));
    expect(container.querySelector("[data-cli-path-note]")?.textContent).toContain("Не удалось проверить PATH");
  });

  test("a foreign gremlin: said so, no buttons", () => {
    const { container } = render(ui(<CliView state={{ state: "foreign", ...base, onPath: true }} onInstall={noop} onRemove={noop} />));
    expect(status(container)?.textContent).toBe("В /Users/u/.local/bin/gremlin уже есть другой файл gremlin, приложение его не трогает");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  test("busy disables the buttons; an error is shown with its detail", () => {
    render(ui(<CliView state={installed} busy="install" error={{ ok: false, code: "write_failed", detail: "EACCES" }} onInstall={noop} onRemove={noop} />));
    expect((screen.getByRole("button", { name: "Переустановить" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Удалить команду" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Не удалось записать команду: EACCES");
  });

  test("English texts", () => {
    const { container } = render(ui(<CliView state={{ ...installed, onPath: false } as CliCommandState} onInstall={noop} onRemove={noop} />, "en"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Command line");
    expect(status(container)?.textContent).toBe("Installed");
    expect(container.querySelector("[data-cli-path-note]")?.textContent).toContain("/Users/u/.local/bin is not on PATH. Add this line to ~/.zshrc");
    expect(screen.getByRole("button", { name: "Remove command" })).toBeTruthy();
    cleanup();
    const dev = render(ui(<CliView state={{ state: "disabled", reason: "dev" }} onInstall={noop} onRemove={noop} />, "en"));
    expect(status(dev.container)?.textContent).toBe("Not available in a dev build: the command runs the daemon of the packaged app");
  });

  test("i18n: Russian and English have the same keys, none empty, no em dash", () => {
    const keys = (o: object, p = ""): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === "object" && v ? keys(v as object, `${p}${k}.`) : [`${p}${k}`]));
    expect(keys(cli237En)).toEqual(keys(cli237Ru));
    const values = (o: object): string[] => Object.values(o).flatMap((v) => (typeof v === "object" && v ? values(v as object) : [String(v)]));
    for (const v of [...values(cli237Ru), ...values(cli237En)]) {
      expect(v.trim()).not.toBe("");
      expect(v).not.toContain("\u2014");
    }
  });
});

describe("CLI-237: the menu item", () => {
  test("«Командная строка» is in the settings menu and selects `cli`", () => {
    const onSelect = vi.fn();
    render(ui(<SettingsSidebar section="general" onSelect={onSelect} onBack={noop} />));
    fireEvent.click(screen.getByRole("button", { name: "Командная строка" }));
    expect(onSelect).toHaveBeenCalledWith("cli");
  });
});

describe("CLI-237: wired to main", () => {
  function fakeApi(initial: CliCommandState) {
    let state = initial;
    const api: CliCommandApi = {
      state: vi.fn(async () => state),
      install: vi.fn(async () => {
        state = installed;
        return { ok: true as const };
      }),
      remove: vi.fn(async () => {
        state = { state: "absent", ...base, onPath: true };
        return { ok: true as const };
      }),
    };
    window.agent = { cliCommand: api } as unknown as AgentApi;
    return api;
  }

  test("without the preload API the section is off as in a dev run", () => {
    const { container } = render(ui(<ConnectedCli />));
    expect(container.querySelector("[data-cli-status]")?.getAttribute("data-cli-status")).toBe("disabled");
  });

  test("asks the state on open, installs, then removes, refreshing after each", async () => {
    const api = fakeApi({ state: "absent", ...base, onPath: true });
    const { container } = render(ui(<ConnectedCli />));
    await waitFor(() => expect(status(container)?.textContent).toBe("Не установлена"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Установить команду" })));
    await waitFor(() => expect(status(container)?.textContent).toBe("Установлена"));
    expect(api.install).toHaveBeenCalledOnce();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Удалить команду" })));
    await waitFor(() => expect(status(container)?.textContent).toBe("Не установлена"));
    expect(api.remove).toHaveBeenCalledOnce();
    expect(api.state).toHaveBeenCalledTimes(3);
  });

  test("a refused install shows its error", async () => {
    const api = fakeApi({ state: "absent", ...base, onPath: true });
    api.install = vi.fn(async () => ({ ok: false as const, code: "foreign" as const }));
    render(ui(<ConnectedCli />));
    await waitFor(() => screen.getByRole("button", { name: "Установить команду" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Установить команду" })));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("В этом месте уже есть другой файл gremlin, приложение его не перезаписывает и не удаляет"));
  });
});

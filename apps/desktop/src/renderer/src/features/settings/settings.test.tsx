// CONN-039: the settings menu, the «Подключения» section and the connection form.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ConnectionInfo, ConnectionModels } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { connectionsProps, CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { ConnectionForm } from "./connections/ConnectionForm";
import { ConnectionsView, contextLabel } from "./connections/ConnectionsView";
import { SettingsSidebar } from "./SettingsSidebar";

const ui = (node: React.ReactNode) => <I18nextProvider i18n={createI18n("ru")}>{node}</I18nextProvider>;
const noop = () => {};

afterEach(cleanup);

describe("settings menu", () => {
  test("sections, the current one, back and the daemon status", () => {
    const onSelect = vi.fn();
    const onBack = vi.fn();
    render(ui(<SettingsSidebar section="connections" onSelect={onSelect} onBack={onBack} daemon={{ version: "0.1.0", pid: 48213 }} />));
    const items = ["Общие", "Подключения", "Профили моделей", "Правила Авто", "Уведомления"].map((name) => screen.getByRole("button", { name }));
    expect(items.map((b) => b.getAttribute("aria-current"))).toEqual([null, "page", null, null, null]);
    fireEvent.click(items[2]!);
    expect(onSelect).toHaveBeenCalledWith("profiles");
    fireEvent.click(screen.getByRole("button", { name: /Назад к сессиям/ }));
    expect(onBack).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("демон 0.1.0 · pid 48213");
  });

  test("without the daemon the status says so", () => {
    render(ui(<SettingsSidebar section="general" onSelect={noop} onBack={noop} offline daemon={{ version: "0.1.0", pid: 1 }} />));
    expect(screen.getByRole("status").textContent).toBe("демон не отвечает");
  });
});

describe("connections", () => {
  const head = (name: string) => screen.getByRole("region", { name });

  test("state of each server as on screen 5", () => {
    render(ui(<ConnectionsView {...connectionsProps()} />));
    expect(head("llama.app").textContent).toContain("3 модели · 2 запуска одновременно");
    expect(head("LM Studio").textContent).toContain("сервер выключен");
    expect(head("LM Studio").textContent).toContain("LM Studio установлен, но сервер не запущен");
    expect(head("Anthropic API").textContent).toContain("ключ задан · 8 одновременно");
    expect(head("OpenRouter").textContent).toContain("нет ключа");
    // A cloud connection never shows a local server's hint.
    expect(head("OpenRouter").textContent).not.toContain("не отвечает");
  });

  test("the model table of an expanded server: context, status, images, role", () => {
    render(ui(<ConnectionsView {...connectionsProps()} />));
    const rows = within(head("llama.app")).getAllByRole("row");
    expect(rows).toHaveLength(4);
    const cells = (i: number) => within(rows[i]!).getAllByRole("cell").map((c) => c.textContent);
    expect(cells(1)).toEqual(["qwen3.8-27b-instruct-q5", "64k", "загружена", "нет", "основная"]);
    expect(cells(2)).toEqual(["qwen3.8-30b-a3b-q4", "128k", "не загружена", "нет", "чипы"]);
    expect(cells(3)).toEqual(["gemma-4-12b-it-q6", "32k", "не загружена", "да", "-"]);
  });

  test("size and quantization go muted after the model id", () => {
    const lm: ConnectionModels = {
      id: "lmstudio",
      online: true,
      reachable: true,
      canLoad: true,
      models: [{ id: "qwen/qwen3.8-27b", contextWindow: 32768, loaded: true, sizeBytes: 19.6 * 1024 ** 3, quantization: "Q5_K_M" }],
    };
    render(ui(<ConnectionsView {...connectionsProps({ models: { ...MODELS, lmstudio: lm }, expanded: new Set(["lmstudio"]) })} />));
    const cell = within(head("LM Studio")).getAllByRole("cell")[0]!;
    expect(cell.textContent).toBe("qwen/qwen3.8-27b19,6 ГБ · Q5_K_M");
    // The full id leads the hint (POLISH-071): a narrow column may cut it.
    expect(cell.getAttribute("title")).toBe("qwen/qwen3.8-27b · 19,6 ГБ · Q5_K_M");
  });

  test("context sizes", () => {
    expect([65536, 131072, 32768, 40960, 200000].map(contextLabel)).toEqual(["64", "128", "32", "40", "195.3"]);
  });

  test("a server expands and collapses with its chevron", () => {
    const onToggle = vi.fn();
    render(ui(<ConnectionsView {...connectionsProps({ onToggle })} />));
    fireEvent.click(screen.getByRole("button", { name: "Показать модели LM Studio" }));
    expect(onToggle).toHaveBeenCalledWith("lmstudio");
    expect(screen.getByRole("button", { name: "Скрыть модели llama.app" }).getAttribute("aria-expanded")).toBe("true");
  });

  test("load and unload only where the server can (canLoad)", () => {
    const onLoad = vi.fn();
    const onUnload = vi.fn();
    const lm: ConnectionModels = {
      id: "lmstudio",
      online: true,
      reachable: true,
      canLoad: true,
      models: [
        { id: "qwen/qwen3.8-27b", contextWindow: 32768, loaded: true },
        { id: "google/gemma-4-12b", contextWindow: 131072, loaded: false },
      ],
    };
    render(ui(<ConnectionsView {...connectionsProps({ models: { ...MODELS, lmstudio: lm }, expanded: new Set(["local", "lmstudio"]), onLoad, onUnload })} />));
    expect(within(head("llama.app")).queryByRole("button", { name: /Загрузить|Выгрузить/ })).toBeNull();
    fireEvent.click(within(head("LM Studio")).getByRole("button", { name: "Выгрузить" }));
    expect(onUnload).toHaveBeenCalledWith("lmstudio", "qwen/qwen3.8-27b");
    fireEvent.click(within(head("LM Studio")).getByRole("button", { name: "Загрузить" }));
    expect(onLoad).toHaveBeenCalledWith("lmstudio", "google/gemma-4-12b");
  });

  test("a load under way replaces the status", () => {
    render(ui(<ConnectionsView {...connectionsProps({ busy: { models: { "local\nqwen3.8-30b-a3b-q4": "loading" } } })} />));
    expect(within(head("llama.app")).getByText("загружается…")).toBeTruthy();
  });

  test("run limit: the menu sets a number or the default", () => {
    const onLimit = vi.fn();
    render(ui(<ConnectionsView {...connectionsProps({ onLimit })} />));
    fireEvent.click(screen.getByRole("button", { name: "Одновременных запусков" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "4" }));
    expect(onLimit).toHaveBeenCalledWith("local", 4);
    fireEvent.click(screen.getByRole("button", { name: "Одновременных запусков" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "по умолчанию (2)" }));
    expect(onLimit).toHaveBeenLastCalledWith("local", null);
  });

  test("found servers without a connection have «Добавить»; installed servers that are off show their hint", () => {
    const onAddFound = vi.fn();
    const ollama = { url: "http://127.0.0.1:11434/v1", port: 11434, type: "openai-compatible" as const, server: "ollama" as const, modelCount: 5 };
    const known = { url: "http://127.0.0.1:9931/v1", port: 9931, type: "llama.app" as const, server: "llama.app" as const, modelCount: 3, connectionId: "local" };
    render(
      ui(
        <ConnectionsView
          {...connectionsProps({
            connections: CONNECTIONS.filter((c) => c.id !== "lmstudio"),
            found: [known, ollama],
            hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }],
            onAddFound,
          })}
        />,
      ),
    );
    expect(screen.getAllByRole("region", { name: "llama.app" })).toHaveLength(1);
    const found = head("Ollama");
    expect(found.textContent).toContain("найден · 5 моделей");
    fireEvent.click(within(found).getByRole("button", { name: "Добавить" }));
    expect(onAddFound).toHaveBeenCalledWith(ollama);
    expect(head("LM Studio").textContent).toContain("сервер выключен");
  });

  test("an error of a connection is a line under it", () => {
    render(ui(<ConnectionsView {...connectionsProps({ errors: { local: { code: "model_load_failed" } } })} />));
    expect(within(head("llama.app")).getByRole("alert").textContent).toBe("Не удалось загрузить модель");
  });
});

describe("connection form", () => {
  const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

  test("a new connection: the type fills the URL and the formats, the key goes as typed", () => {
    const onSubmit = vi.fn();
    render(ui(<ConnectionForm onTest={noop} onSubmit={onSubmit} onCancel={noop} />));
    fireEvent.click(screen.getByRole("button", { name: "Тип" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Anthropic" }));
    expect(field("URL").value).toBe("https://api.anthropic.com");
    expect(screen.getByRole("button", { name: "Формат" }).textContent).toBe("Anthropic Messages");
    expect((screen.getByRole("button", { name: "Формат" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field("Ключ"), { target: { value: "sk-test" } });
    expect(field("Ключ").type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect(onSubmit).toHaveBeenCalledWith({ type: "anthropic", url: "https://api.anthropic.com", format: "messages", apiKey: "sk-test" });
  });

  const saved: ConnectionInfo = { ...CONNECTIONS[2]!, name: "Мой Anthropic", displayName: "Мой Anthropic" };

  test("a saved key is never shown: «ключ задан», «Заменить», «Удалить»", () => {
    const onSubmit = vi.fn();
    const { container } = render(ui(<ConnectionForm connection={saved} onTest={noop} onSubmit={onSubmit} onCancel={noop} onRemove={noop} />));
    expect(container.querySelector("input[type=password]")).toBeNull();
    expect(screen.getByText("ключ задан")).toBeTruthy();
    // Nothing changed: nothing is sent but the save itself.
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(onSubmit).toHaveBeenLastCalledWith({});
    fireEvent.click(screen.getByRole("button", { name: "Заменить" }));
    fireEvent.change(field("Ключ"), { target: { value: "sk-new" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(onSubmit).toHaveBeenLastCalledWith({ apiKey: "sk-new" });
    fireEvent.click(screen.getByRole("button", { name: "Оставить" }));
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(onSubmit).toHaveBeenLastCalledWith({ apiKey: null });
  });

  test("changes send only what changed; an empty name clears it", () => {
    const onSubmit = vi.fn();
    render(ui(<ConnectionForm connection={saved} onTest={noop} onSubmit={onSubmit} onCancel={noop} />));
    fireEvent.change(field("Название"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(onSubmit).toHaveBeenLastCalledWith({ name: null });
  });

  test("«Проверить связь» and its result per format", () => {
    const onTest = vi.fn();
    const { rerender } = render(ui(<ConnectionForm onTest={onTest} onSubmit={noop} onCancel={noop} />));
    fireEvent.change(field("URL"), { target: { value: "http://127.0.0.1:8080/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "Проверить связь" }));
    expect(onTest).toHaveBeenCalledWith({ type: "openai-compatible", url: "http://127.0.0.1:8080/v1", format: "chat" });
    rerender(
      ui(
        <ConnectionForm
          onTest={onTest}
          onSubmit={noop}
          onCancel={noop}
          test={{ running: false, result: { reachable: true, auth: "ok", formats: { chat: true, responses: false, messages: null } } }}
        />,
      ),
    );
    expect(screen.getByRole("status").textContent).toBe(
      "Сервер отвечает · ключ принят · OpenAI Chat: есть · Responses: нет · Anthropic Messages: не проверено",
    );
  });

  test("Escape cancels, «Удалить подключение» asks to remove", () => {
    const onCancel = vi.fn();
    const onRemove = vi.fn();
    render(ui(<ConnectionForm connection={saved} onTest={noop} onSubmit={noop} onCancel={onCancel} onRemove={onRemove} />));
    fireEvent.click(screen.getByRole("button", { name: "Удалить подключение" }));
    expect(onRemove).toHaveBeenCalled();
    act(() => {
      fireEvent.keyDown(field("Название"), { key: "Escape" });
    });
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("after the first review round", () => {
  test("a hint about a port a connection already shows is left out", () => {
    render(ui(<ConnectionsView {...connectionsProps({ hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }] })} />));
    expect(screen.getAllByRole("region", { name: "LM Studio" })).toHaveLength(1);
  });

  test("a found server being added waits; a failed add says why beside it", () => {
    const ollama = { url: "http://127.0.0.1:11434/v1", port: 11434, type: "openai-compatible" as const, server: "ollama" as const };
    render(
      ui(
        <ConnectionsView
          {...connectionsProps({ found: [ollama], busy: { adding: new Set([ollama.url]) }, foundErrors: { [ollama.url]: { code: "config_write_failed" } } })}
        />,
      ),
    );
    const row = screen.getByRole("region", { name: "Ollama" });
    expect((within(row).getByRole("button", { name: "Добавить" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(row).getByRole("alert").textContent).toBe("Не удалось записать config.json демона");
  });

  test("checking a change sends what Save would: a key marked for removal goes as null", () => {
    const onTest = vi.fn();
    const saved: ConnectionInfo = { ...CONNECTIONS[2]! };
    render(ui(<ConnectionForm connection={saved} onTest={onTest} onSubmit={noop} onCancel={noop} />));
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    fireEvent.click(screen.getByRole("button", { name: "Проверить связь" }));
    expect(onTest).toHaveBeenCalledWith({ type: "anthropic", url: "https://api.anthropic.com", format: "messages", apiKey: null });
  });

  test("esc in a dropdown menu closes it and gives the focus back to its value", () => {
    render(ui(<ConnectionsView {...connectionsProps()} />));
    const trigger = screen.getByRole("button", { name: "Одновременных запусков" });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("after the second review round", () => {
  test("a cloud connection whose provider does not answer says so next to its key", () => {
    const scan: ConnectionModels = { id: "anthropic", online: false, reachable: false, canLoad: false, models: [] };
    render(ui(<ConnectionsView {...connectionsProps({ models: { ...MODELS, anthropic: scan } })} />));
    expect(screen.getByRole("region", { name: "Anthropic API" }).textContent).toContain("ключ задан · не отвечает");
  });

  test("a cloud provider that answers with an error but no `auth_required` is not answering, not a key problem", () => {
    const failed: ConnectionModels = { id: "anthropic", online: false, reachable: true, canLoad: false, models: [] };
    const { unmount } = render(ui(<ConnectionsView {...connectionsProps({ models: { ...MODELS, anthropic: failed } })} />));
    expect(screen.getByRole("region", { name: "Anthropic API" }).textContent).toContain("ключ задан · не отвечает");
    unmount();
    const refused: ConnectionModels = { ...failed, hint: { code: "auth_required", params: { port: 443 } } };
    render(ui(<ConnectionsView {...connectionsProps({ models: { ...MODELS, anthropic: refused } })} />));
    expect(screen.getByRole("region", { name: "Anthropic API" }).textContent).not.toContain("не отвечает");
  });

  test("a stored run limit outside the menu's steps is offered too", () => {
    const conns = CONNECTIONS.map((c) => (c.id === "local" ? { ...c, maxConcurrent: 7, limit: 7 } : c));
    render(ui(<ConnectionsView {...connectionsProps({ connections: conns })} />));
    fireEvent.click(screen.getByRole("button", { name: "Одновременных запусков" }));
    expect(screen.getByRole("menuitem", { name: "7" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "8" })).toBeTruthy();
  });

  test("editing a checked field reports it, so the old check goes", () => {
    const onEdit = vi.fn();
    render(ui(<ConnectionForm onTest={noop} onSubmit={noop} onCancel={noop} onEdit={onEdit} />));
    fireEvent.change(screen.getByLabelText("URL"), { target: { value: "http://127.0.0.1:1/v1" } });
    expect(onEdit).toHaveBeenCalled();
  });
});

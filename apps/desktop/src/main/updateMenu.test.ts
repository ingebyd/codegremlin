// @vitest-environment node
// POLISH-139: «Check for Updates…» of the app menu with a fake updater and a fake `dialog.showMessageBox`.
import type { MenuItemConstructorOptions, MessageBoxOptions } from "electron";
import { describe, expect, test, vi } from "vitest";
import type { UpdateInstallResult, UpdateState } from "../shared/api";
import type { Language } from "../shared/language";
import { appMenuTemplate, createUpdateMenuAction, type UpdateMenuDeps } from "./updateMenu";

function setup(opts: { state?: UpdateState; responses?: number[]; install?: UpdateInstallResult; language?: Language; dev?: boolean } = {}) {
  const boxes: MessageBoxOptions[] = [];
  const responses = [...(opts.responses ?? [])];
  const check = vi.fn(async (_manual: boolean) => opts.state ?? ({ state: "idle" } as UpdateState));
  const install = vi.fn(async (_version: string) => opts.install ?? ({ ok: true } as UpdateInstallResult));
  const deps: UpdateMenuDeps = {
    updater: opts.dev ? null : { check, state: { state: "idle" } },
    install,
    showMessageBox: async (o) => {
      boxes.push(o);
      return { response: responses.shift() ?? 0 };
    },
    language: () => opts.language ?? "ru",
    icon: "/icon.png",
  };
  return { action: createUpdateMenuAction(deps), boxes, check, install };
}

describe("Check for Updates… (POLISH-139)", () => {
  test("no update: «latest version» with OK, a manual check", async () => {
    const { action, boxes, check } = setup({ state: { state: "idle", checkedAt: 1 } });
    await action();
    expect(check).toHaveBeenCalledWith(true);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toMatchObject({ message: "У вас установлена последняя версия.", buttons: ["OK"], icon: "/icon.png" });
  });

  test("ready: «Доступна версия» with «Обновить» and «Закрыть»; «Закрыть» installs nothing", async () => {
    const { action, boxes, install } = setup({ state: { state: "ready", version: "0.5.0" }, responses: [1] });
    await action();
    expect(boxes[0]).toMatchObject({ message: "Доступна версия 0.5.0", buttons: ["Обновить", "Закрыть"], defaultId: 0, cancelId: 1 });
    expect(install).not.toHaveBeenCalled();
  });

  test("«Обновить» installs the version the dialog named", async () => {
    const { action, boxes, install } = setup({ state: { state: "ready", version: "0.5.0" }, responses: [0] });
    await action();
    expect(install).toHaveBeenCalledWith("0.5.0");
    expect(boxes).toHaveLength(1);
  });

  test("a failed install says why", async () => {
    const { action, boxes } = setup({ state: { state: "ready", version: "0.5.0" }, responses: [0], install: { ok: false, code: "dmg" } });
    await action();
    expect(boxes).toHaveLength(2);
    expect(boxes[1]).toMatchObject({ message: "Не удалось установить обновление", buttons: ["OK"] });
    expect(boxes[1].detail).toContain("образа диска");
  });

  test("error: the reason in the wording of «Обновления», with OK", async () => {
    const { action, boxes } = setup({ state: { state: "error", code: "network" } });
    await action();
    expect(boxes[0]).toMatchObject({ message: "Не удалось проверить обновления", detail: "Не удалось связаться с сервером обновлений", buttons: ["OK"] });
  });

  test("error with a version: no_archive names the release", async () => {
    const { action, boxes } = setup({ state: { state: "error", code: "no_archive", detail: "0.6.0" }, language: "en" });
    await action();
    expect(boxes[0]).toMatchObject({ message: "Could not check for updates", detail: "Release 0.6.0 has no build for this Mac" });
  });

  test("English texts", async () => {
    const idle = setup({ language: "en" });
    await idle.action();
    expect(idle.boxes[0]).toMatchObject({ message: "You have the latest version.", buttons: ["OK"] });
    const ready = setup({ state: { state: "ready", version: "1.0.0" }, responses: [1], language: "en" });
    await ready.action();
    expect(ready.boxes[0]).toMatchObject({ message: "Version 1.0.0 is available", buttons: ["Update", "Close"] });
  });

  test("dev run: the answer of the settings in dev", async () => {
    const { action, boxes } = setup({ dev: true });
    await action();
    expect(boxes[0]).toMatchObject({ message: "Обновления недоступны в dev-сборке", buttons: ["OK"] });
  });

  test("installing: no dialog", async () => {
    const { action, boxes } = setup({ state: { state: "installing", version: "0.5.0" } });
    await action();
    expect(boxes).toHaveLength(0);
  });

  test("a second click while the first is answered starts no check and no dialog", async () => {
    let finish!: (s: UpdateState) => void;
    const boxes: MessageBoxOptions[] = [];
    const check = vi.fn(() => new Promise<UpdateState>((r) => (finish = r)));
    const action = createUpdateMenuAction({
      updater: { check, state: { state: "idle" } },
      install: async () => ({ ok: true }),
      showMessageBox: async (o) => (boxes.push(o), { response: 0 }),
      language: () => "ru",
    });
    const first = action();
    await action();
    expect(check).toHaveBeenCalledTimes(1);
    finish({ state: "idle" });
    await first;
    expect(boxes).toHaveLength(1);
    // Once answered, a click checks again.
    const third = action();
    finish({ state: "idle" });
    await third;
    expect(check).toHaveBeenCalledTimes(2);
  });
});

test("a click during a background check checks again on its own once that one ends", async () => {
  const boxes: MessageBoxOptions[] = [];
  // The background check failed quietly and came back as the last `idle`; the manual one sees the error.
  const results: UpdateState[] = [{ state: "idle", checkedAt: 50 }, { state: "error", code: "network" }];
  const updater = { state: { state: "checking" } as UpdateState, check: vi.fn(async (_manual: boolean) => results.shift()!) };
  const action = createUpdateMenuAction({
    updater,
    install: async () => ({ ok: true }),
    showMessageBox: async (o) => (boxes.push(o), { response: 0 }),
    language: () => "ru",
    now: () => 100,
  });
  await action();
  expect(updater.check).toHaveBeenCalledTimes(2);
  expect(boxes[0]).toMatchObject({ message: "Не удалось проверить обновления", detail: "Не удалось связаться с сервером обновлений" });
});

test("a background check that downloaded an update offers it without a second check", async () => {
  const boxes: MessageBoxOptions[] = [];
  const updater = { state: { state: "downloading", version: "0.5.0", received: 1, total: 2 } as UpdateState, check: vi.fn(async () => ({ state: "ready", version: "0.5.0" }) as UpdateState) };
  const action = createUpdateMenuAction({ updater, install: async () => ({ ok: true }), showMessageBox: async (o) => (boxes.push(o), { response: 1 }), language: () => "ru" });
  await action();
  expect(updater.check).toHaveBeenCalledTimes(1);
  expect(boxes[0].message).toBe("Доступна версия 0.5.0");
});

test("a joined check's own answer is shown without a second check: an error, a fresh idle", async () => {
  for (const result of [{ state: "error", code: "checksum_mismatch" }, { state: "idle", checkedAt: 150 }] as UpdateState[]) {
    const boxes: MessageBoxOptions[] = [];
    const updater = { state: { state: "checking" } as UpdateState, check: vi.fn(async () => result) };
    const action = createUpdateMenuAction({ updater, install: async () => ({ ok: true }), showMessageBox: async (o) => (boxes.push(o), { response: 0 }), language: () => "ru", now: () => 100 });
    await action();
    expect(updater.check).toHaveBeenCalledTimes(1);
    expect(boxes).toHaveLength(1);
  }
});

describe("app menu (POLISH-139)", () => {
  const appSubmenu = (lang: Language, onCheck = () => {}) =>
    (appMenuTemplate("Code Gremlin", lang, onCheck)[0].submenu as MenuItemConstructorOptions[]);

  test("the item comes right after About and runs the check", () => {
    const onCheck = vi.fn();
    const items = appSubmenu("en", onCheck);
    expect(items[0].role).toBe("about");
    expect(items[1].label).toBe("Check for Updates…");
    (items[1].click as () => void)();
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  test("Russian label", () => {
    expect(appSubmenu("ru")[1].label).toBe("Проверить обновления…");
  });
});

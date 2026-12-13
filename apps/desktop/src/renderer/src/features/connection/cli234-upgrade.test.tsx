// CLI-234: while main replaces a daemon of an older app version the window shows a calm status (no «Нет связи»), and
// the daemon status that ends the restart becomes the window's.
import { act, cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentApi, DaemonStatus, DaemonUpgradePhase } from "../../../../shared/api";
import { followDaemonUpgrade, useDaemonStatusStore } from "@/app/daemonStatus";
import { createI18n } from "@/i18n";
import { ConnectedUpgradeBanner } from "./connected";

type Listener = (phase: DaemonUpgradePhase, status?: DaemonStatus) => void;
let listener: Listener | null;
let initial: DaemonUpgradePhase;

beforeEach(() => {
  listener = null;
  initial = null;
  useDaemonStatusStore.setState({ status: { state: "starting" }, busy: false, restartFailure: null, upgrade: null });
  window.agent = {
    daemonUpgradePhase: () => Promise.resolve(initial),
    onDaemonUpgrade: (l: Listener) => {
      listener = l;
      return () => (listener = null);
    },
  } as unknown as AgentApi;
});
afterEach(() => {
  cleanup();
  delete (window as { agent?: AgentApi }).agent;
});

const strip = (lang: "ru" | "en" = "ru") =>
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <ConnectedUpgradeBanner />
    </I18nextProvider>,
  );

describe("the strip while an older daemon is replaced", () => {
  test("nothing without a replacement; a calm status while it waits and while it restarts", async () => {
    initial = "waiting";
    const stop = followDaemonUpgrade();
    const { container } = strip();
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe("Готов новый демон: он заменит текущий, когда работа закончится");
    expect(container.querySelector("button")).toBeNull();
    act(() => listener!("restarting"));
    expect(container.querySelector("[data-daemon-upgrade]")!.getAttribute("data-daemon-upgrade")).toBe("restarting");
    expect(screen.getByRole("status").textContent).toBe("Переключаюсь на демон этой версии приложения…");
    const ready: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:5", port: 5, token: "t", owned: true, pid: 9 } };
    act(() => listener!(null, ready));
    expect(container.querySelector("[data-daemon-upgrade]")).toBeNull();
    // The restarted daemon is the window's now (the app's own: «Перезапустить демон» works for it).
    expect(useDaemonStatusStore.getState().status).toEqual(ready);
    stop();
    expect(listener).toBeNull();
  });

  test("English", async () => {
    initial = "restarting";
    const stop = followDaemonUpgrade();
    strip("en");
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe("Switching to the daemon of this app version…");
    stop();
  });
});

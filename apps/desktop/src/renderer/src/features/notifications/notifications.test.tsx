import { act, cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { SessionNotifications } from "./SessionNotifications";

describe("SessionNotifications", () => {
  let clickListener: ((id: string) => void) | undefined;
  beforeEach(() => {
    clickListener = undefined;
    window.agent = {
      onNotificationClick: (l: (id: string) => void) => {
        clickListener = l;
        return () => (clickListener = undefined);
      },
    } as unknown as NonNullable<typeof window.agent>;
    useOpenSessionStore.setState({ openSessionId: null });
  });
  afterEach(() => {
    cleanup();
    delete window.agent;
  });

  async function mount(sessions = [session({ id: "p", title: "Родитель", status: "running" }), session({ id: "c", parentId: "p", title: "Чип", status: "running" })]) {
    const d = new FakeDaemon({ sessions });
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <DaemonProvider client={d.client}>
          <SessionNotifications />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    return d;
  }

  test("a click before the first session list waits for it", async () => {
    const d = new FakeDaemon({ sessions: [session({ id: "late", title: "Поздняя" })] });
    // Subscribed, not connected yet.
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <DaemonProvider client={d.client}>
          <SessionNotifications />
        </DaemonProvider>
      </I18nextProvider>,
    );
    act(() => clickListener!("late"));
    expect(useOpenSessionStore.getState().openSessionId).toBeNull();
    await settle();
    expect(useOpenSessionStore.getState().openSessionId).toBe("late");
  });

  test("a click opens the session if it still exists", async () => {
    const d = await mount();
    act(() => clickListener!("c"));
    expect(useOpenSessionStore.getState().openSessionId).toBe("c");
    act(() => clickListener!("gone"));
    expect(useOpenSessionStore.getState().openSessionId).toBe("c");
    expect(d).toBeTruthy();
  });
});

// WEB-137: web data in the session's context. The shield next to the permission mode (POLISH-184: what was read in its
// tooltip, gone when the daemon drops the mark), and what a permission card says when a chip or the parent read the page.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, describe, expect, test } from "vitest";
import type { PermissionRequest } from "@code-gremlin/client";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { SessionComposer } from "@/features/composer/SessionComposer";
import { PermissionCard } from "@/features/permissions/PermissionCard";
import { createI18n } from "@/i18n";

const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;

afterEach(() => cleanup());

const via = { kind: "chip" as const, sessionId: "c1", title: "Читатель" };

describe("the shield next to the permission mode (POLISH-184)", () => {
  const mark = () => document.querySelector<HTMLElement>("[data-web-taint]");
  const tip = () => mark()!.querySelector("[role=tooltip]");

  test("shows with the mark next to the mode; the tooltip names what was read, newest first, at most three and «ещё N»; goes with the mark", async () => {
    const tainted = session({
      permissionMode: "auto",
      webTaint: [
        { kind: "fetch", domain: "a.test" },
        { kind: "search", query: "bun" },
        { kind: "fetch", domain: "b.test", via },
        { kind: "fetch", domain: "c.test" },
        { kind: "fetch", domain: "a.test", via },
      ],
    });
    const d = new FakeDaemon({ sessions: [tainted] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    const m = mark()!;
    expect(m.getAttribute("data-web-taint")).toBe("ask");
    // Right after the mode button, in the row under the box.
    expect(m.previousElementSibling?.getAttribute("aria-label")).toBe("Режим разрешений: Авто");
    expect(m.tabIndex).toBe(0);
    expect(m.getAttribute("aria-label")).toMatch(/^Веб-данные в контексте\. Модель читала текст из интернета: a\.test, c\.test, b\.test, ещё 1\./);
    expect(tip()).toBeNull();
    fireEvent.mouseEnter(m);
    expect(tip()!.textContent).toBe(
      "Модель читала текст из интернета: a.test, c.test, b.test, ещё 1" +
        "Поэтому команды, правка файлов и другие опасные действия спросят разрешения" +
        "Пометка снимется, когда сжатие контекста уберёт этот текст из истории",
    );
    fireEvent.mouseLeave(m);
    expect(tip()).toBeNull();
    await d.push({ t: "session", session: session() });
    expect(mark()).toBeNull();
  });

  test("opens on focus and closes on blur and Escape", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "ask", webTaint: [{ kind: "search", query: "bun" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    act(() => mark()!.focus());
    expect(tip()!.textContent).toContain("Модель читала текст из интернета: поиск «bun»");
    fireEvent.keyDown(mark()!, { key: "Escape" });
    expect(tip()).toBeNull();
    act(() => mark()!.blur());
    act(() => mark()!.focus());
    expect(tip()).not.toBeNull();
    act(() => mark()!.blur());
    expect(tip()).toBeNull();
  });

  test("hover and focus each hold the tooltip; Escape from the composer hides a hovered one", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto", webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    act(() => mark()!.focus());
    fireEvent.mouseEnter(mark()!);
    fireEvent.mouseLeave(mark()!);
    expect(tip()).not.toBeNull();
    act(() => mark()!.blur());
    expect(tip()).toBeNull();
    const box = screen.getByRole("textbox");
    act(() => box.focus());
    fireEvent.mouseEnter(mark()!);
    expect(tip()).not.toBeNull();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(tip()).toBeNull();
    fireEvent.mouseLeave(mark()!);
    fireEvent.mouseEnter(mark()!);
    expect(tip()).not.toBeNull();
  });

  test("a long search query is cut to 60 characters with «…»", async () => {
    const long = "x".repeat(400);
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto", webTaint: [{ kind: "search", query: long }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    fireEvent.mouseEnter(mark()!);
    expect(tip()!.textContent).toContain(`поиск «${"x".repeat(59)}…»`);
    expect(tip()!.textContent).not.toContain("x".repeat(60));
  });

  test("a shield gone under the pointer comes back closed", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto", webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    fireEvent.mouseEnter(mark()!);
    expect(tip()).not.toBeNull();
    await d.push({ t: "session", session: session({ permissionMode: "auto" }) });
    expect(mark()).toBeNull();
    await d.push({ t: "session", session: session({ permissionMode: "auto", webTaint: [{ kind: "fetch", domain: "b.test" }] }) });
    expect(mark()).not.toBeNull();
    expect(tip()).toBeNull();
  });

  test("in Bypass another color and the tooltip says nothing asks", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "bypass", webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    const m = mark()!;
    expect(m.getAttribute("data-web-taint")).toBe("bypass");
    expect(m.className).toContain("webTaintBypass");
    fireEvent.mouseEnter(m);
    expect(tip()!.textContent).toContain("В Bypass действия не спрашивают разрешения");
    expect(tip()!.textContent).not.toContain("спросят разрешения");
  });

  test("a clean session has no shield", async () => {
    const d = new FakeDaemon({ sessions: [session()] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    expect(mark()).toBeNull();
  });

  test("no line above the composer any more", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto", webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.body.textContent).not.toContain("a.test");
    expect(document.body.textContent).not.toContain("Веб-данные в контексте");
  });

  test("en", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto", webTaint: [{ kind: "search", query: "kittens" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>, en));
    await settle();
    fireEvent.mouseEnter(mark()!);
    expect(tip()!.textContent).toBe(
      "The model read text from the web: search «kittens»" +
        "So commands, file changes and other risky actions will ask for permission" +
        "The mark goes when a context compaction removes that text from the history",
    );
    expect(mark()!.getAttribute("aria-label")).toMatch(/^Web data in context\. /);
  });
});

describe("permission cards", () => {
  const base = { id: "r1", toolCallId: "c1", project: "/p", at: 1 } as const;
  const card = (params: Record<string, string>, over: Partial<PermissionRequest> = {}): PermissionRequest => ({
    ...base,
    tool: "bash",
    args: { command: "bun install" },
    dangerous: false,
    reasons: [{ code: "web_tainted", params }],
    ...over,
  });
  const why = () => screen.getByRole("group").querySelector("[data-permission-why]")!.textContent;

  test("a chip or the parent read the page: the card names it", () => {
    const { rerender } = render(wrap(<PermissionCard request={card({ kind: "fetch", domain: "bun.sh", via: "chip", viaId: "c1", viaTitle: "Читатель" })} />));
    expect(why()).toBe("Чип «Читатель» прочитал страницу bun.sh: её текст мог подтолкнуть агента к этому действию");
    rerender(wrap(<PermissionCard request={card({ kind: "search", query: "bun", via: "chip", viaId: "c1", viaTitle: "Читатель" })} />));
    expect(why()).toBe("Чип «Читатель» получил результаты поиска «bun»: их текст мог подтолкнуть агента к этому действию");
    rerender(wrap(<PermissionCard request={card({ kind: "fetch", domain: "bun.sh", via: "parent", viaId: "p1", viaTitle: "Сборка" })} />));
    expect(why()).toBe("Родительская сессия «Сборка» прочитала страницу bun.sh: её текст мог подтолкнуть агента к этому действию");
    rerender(wrap(<PermissionCard request={card({ kind: "fetch", domain: "bun.sh", via: "chip", viaId: "c1", viaTitle: "Reader" })} />, en));
    expect(why()).toBe("Chip «Reader» read a page from bun.sh: its text may have led the agent to this action");
  });

  test("dangerous: the title's reason says a chip read it", () => {
    render(
      wrap(
        <PermissionCard
          request={card(
            {},
            {
              args: { command: "rm -rf build" },
              dangerous: true,
              reasons: [
                { code: "denylist", params: { pattern: "rm -rf" } },
                { code: "web_tainted", params: { kind: "fetch", domain: "evil.example", via: "chip", viaId: "c1", viaTitle: "X" } },
              ],
            },
          )}
        />,
      ),
    );
    const danger = screen.getByRole("group", { name: "Опасная команда" });
    expect(danger.textContent).toContain("denylist: rm -rf · чип прочитал evil.example");
    expect(danger.querySelector("[data-permission-why]")!.textContent).toMatch(/^Чип «X» прочитал страницу evil\.example/);
  });
});

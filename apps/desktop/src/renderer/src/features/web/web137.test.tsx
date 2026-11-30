// WEB-137: web data in the session's context. The quiet line above the composer (with what was read, its tooltip, and
// gone when the daemon drops the mark), and what a permission card says when a chip or the parent read the page.
import { cleanup, render, screen } from "@testing-library/react";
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

describe("the line above the composer", () => {
  test("names what is in the context, newest first, at most three and «ещё N»; goes with the mark", async () => {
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
    const line = document.querySelector("[data-web-taint]")!;
    expect(line.textContent).toBe("Веб-данные в контексте: опасные действия спрашивают · a.test, c.test, b.test, ещё 1");
    expect(line.getAttribute("title")).toMatch(/^В контексте сессии есть текст из интернета: a\.test, c\.test, b\.test, поиск «bun»\./);
    expect(line.getAttribute("title")).toContain("когда сжатие контекста уберёт этот текст");
    await d.push({ t: "session", session: session() });
    expect(document.querySelector("[data-web-taint]")).toBeNull();
  });

  test("in Bypass the line says nothing asks", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "bypass", webTaint: [{ kind: "fetch", domain: "a.test" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    const line = document.querySelector("[data-web-taint]")!;
    expect(line.textContent).toBe("Веб-данные в контексте: в Bypass действия не спрашивают · a.test");
    expect(line.getAttribute("title")).toContain("В режиме Bypass агент выполняет действия без разрешения");
  });

  test("a clean session has no line", async () => {
    const d = new FakeDaemon({ sessions: [session()] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>));
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("[data-web-taint]")).toBeNull();
  });

  test("en", async () => {
    const d = new FakeDaemon({ sessions: [session({ permissionMode: "auto", webTaint: [{ kind: "search", query: "kittens" }] })] });
    render(wrap(<DaemonProvider client={d.client}><SessionComposer sessionId="s1" /></DaemonProvider>, en));
    await settle();
    expect(document.querySelector("[data-web-taint]")!.textContent).toBe("Web data in context: risky actions ask · search «kittens»");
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

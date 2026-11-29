// GUI-033: the status sign of a sidebar row stands on the right, in the slot of the row «…», after the
// title and the chip count; the row's button names the status for screen readers. What shows on
// hover and focus (sign or «…») is CSS, checked in Electron by `check:row-hover`.
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test } from "vitest";
import type { SessionMeta } from "@code-gremlin/client";
import { session } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { SESSION_STATUSES } from "@/ui";
import { SessionTree } from "./SessionTree";
import { groupProjects } from "./tree";

const ROOT = "/Users/me/dev/coding-agent";
const ui = (node: React.ReactNode) => <I18nextProvider i18n={createI18n("ru")}>{node}</I18nextProvider>;
const noop = () => {};

afterEach(cleanup);

const STATUS_RU: Record<SessionMeta["status"], string> = {
  queued: "в очереди",
  running: "работает",
  waiting: "ждёт ответа",
  done: "готово",
  error: "ошибка",
  stopped: "остановлено",
};

describe("status slot on the right of a row", () => {
  const parent = session({ id: "p", title: "Демон", repoRoot: ROOT, status: "waiting", recap: "Ждёт разрешения", createdAt: 1 });
  const chips = SESSION_STATUSES.map((status, i) => session({ id: `c-${status}`, parentId: "p", title: `Чип ${status}`, repoRoot: ROOT, status, recap: "итог", createdAt: 2 + i }));
  const tree = (props: { renamingId?: string } = {}) =>
    render(ui(<SessionTree projects={groupProjects([parent, ...chips], undefined)} activeId="p" onMenu={noop} onRenameSubmit={noop} {...props} />));

  test("the sign and «…» share one slot after the title and the chip count, on every row and status", () => {
    const { container } = tree();
    const rows = [...container.querySelectorAll<HTMLElement>("[data-session-id]")];
    expect(rows).toHaveLength(1 + SESSION_STATUSES.length);
    for (const row of rows) {
      const head = row.querySelector("[data-row-title]")!.parentElement!;
      const slot = head.lastElementChild!;
      // The sign is the slot's first child, «…» the second; nothing of the head comes after the slot.
      expect(slot.firstElementChild!.hasAttribute("data-status")).toBe(true);
      expect(slot.children[1]!.getAttribute("aria-haspopup")).toBe("menu");
      expect(head.firstElementChild!.hasAttribute("data-row-title")).toBe(true);
    }
    // The chip count stands between the title and the slot.
    const head = rows[0]!.querySelector("[data-row-title]")!.parentElement!;
    expect([...head.children].map((c) => (c.hasAttribute("data-row-count") ? "count" : c.hasAttribute("data-row-title") ? "title" : "slot"))).toEqual(["title", "count", "slot"]);
    expect(rows.slice(1).map((r) => r.querySelector("[data-status]")!.getAttribute("data-status"))).toEqual([...SESSION_STATUSES]);
  });

  test("the row's button names its status (the sign is hidden from screen readers)", () => {
    tree();
    expect(screen.getByRole("button", { name: "Демон, 6 чипов, ждёт ответа", current: true })).toBeTruthy();
    for (const status of SESSION_STATUSES) {
      expect(screen.getByRole("button", { name: `Чип ${status}, ${STATUS_RU[status]}` })).toBeTruthy();
    }
    for (const sign of document.querySelectorAll("[data-status]")) expect(sign.getAttribute("aria-hidden")).toBe("true");
  });

  test("a row being renamed keeps its sign on the right and has no «…»", () => {
    const { container } = tree({ renamingId: "c-done" });
    const row = container.querySelector<HTMLElement>('[data-session-id="c-done"]')!;
    const head = row.firstElementChild!;
    expect(row.querySelector("[data-status]")!.getAttribute("data-status")).toBe("done");
    expect(row.querySelector('[aria-haspopup="menu"]')).toBeNull();
    expect(head.lastElementChild!.querySelector("[data-status]")).toBeTruthy();
  });
});

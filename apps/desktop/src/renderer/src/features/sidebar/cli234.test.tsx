// CLI-234: a session the command line created carries the origin `cli`; its sidebar row shows a small «CLI» mark after
// the title (before the chip count), and the row's name says so. Chips and the app's sessions have no mark.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test } from "vitest";
import { session } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { SessionTree } from "./SessionTree";
import { groupProjects } from "./tree";

const ROOT = "/Users/me/dev/coding-agent";
const noop = () => {};

afterEach(cleanup);

describe("the «CLI» mark of a sidebar row", () => {
  const fromCli = session({ id: "cli", title: "Ревью коммита", repoRoot: ROOT, status: "done", recap: "итог", createdAt: 1, origin: "cli" });
  const chip = session({ id: "chip", parentId: "cli", title: "Чип", repoRoot: ROOT, status: "running", recap: "", createdAt: 2 });
  const fromApp = session({ id: "app", title: "Из окна", repoRoot: ROOT, status: "done", recap: "итог", createdAt: 3 });
  const tree = (lang: "ru" | "en" = "ru", onSelect: (id: string) => void = noop) =>
    render(
      <I18nextProvider i18n={createI18n(lang)}>
        <SessionTree projects={groupProjects([fromCli, chip, fromApp], undefined)} activeId="app" onSelect={onSelect} onMenu={noop} onRenameSubmit={noop} />
      </I18nextProvider>,
    );

  test("only the CLI's session has the mark, after its title and before the chip count", () => {
    const { container } = tree();
    const marks = container.querySelectorAll("[data-row-origin]");
    expect(marks).toHaveLength(1);
    const mark = marks[0]!;
    expect(mark.textContent).toBe("CLI");
    expect(mark.getAttribute("title")).toBe("Создана из командной строки");
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.closest("[data-session-id]")!.getAttribute("data-session-id")).toBe("cli");
    const head = mark.parentElement!;
    expect([...head.children].map((c) => (c.hasAttribute("data-row-title") ? "title" : c.hasAttribute("data-row-origin") ? "cli" : c.hasAttribute("data-row-count") ? "count" : "slot"))).toEqual(["title", "cli", "count", "slot"]);
  });

  test("the row's name says it came from the command line", () => {
    tree();
    expect(screen.getByRole("button", { name: "Ревью коммита, 1 чип, из командной строки, готово" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Из окна, готово", current: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Чип, работает" })).toBeTruthy();
  });

  test("a click on the mark (which sits above the row's button for its tooltip) opens the session", () => {
    const picked: string[] = [];
    const { container } = tree("ru", (id) => picked.push(id));
    fireEvent.click(container.querySelector("[data-row-origin]")!);
    expect(picked).toEqual(["cli"]);
  });

  test("in English too", () => {
    const { container } = tree("en");
    expect(container.querySelector("[data-row-origin]")!.getAttribute("title")).toBe("Created from the command line");
    expect(screen.getByRole("button", { name: "Ревью коммита, 1 chip, from the command line, done" })).toBeTruthy();
  });
});

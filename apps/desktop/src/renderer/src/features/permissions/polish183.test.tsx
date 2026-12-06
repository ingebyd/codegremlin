// POLISH-183: while ↵ does not allow a request, «Разрешить» is as wide as its text (the «↵» hint takes
// no room); when ↵ works, the hint is there. A command about a hint wide does not flip «cut» on and off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PermissionRequest } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { PermissionCard } from "./PermissionCard";

const ru = createI18n("ru");

const request = (command: string): PermissionRequest => ({
  id: "r1",
  toolCallId: "c1",
  tool: "bash",
  args: { command },
  dangerous: false,
  reasons: [{ code: "unknown_command", params: { command } }],
  alwaysRules: [{ kind: "command", prefix: "pnpm add" }],
  project: "/Users/me/dev/Code-Gremlin",
  at: 1,
});

const card = (command: string) =>
  render(
    <I18nextProvider i18n={ru}>
      <PermissionCard request={request(command)} onReply={() => {}} />
    </I18nextProvider>,
  );

const hintOf = () => screen.getByRole("button", { name: /Разрешить/ }).querySelector<HTMLElement>("[data-button-hint]")!;

const observers: (() => void)[] = [];
beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private cb: () => void) {}
      observe() {
        observers.push(this.cb);
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("«Разрешить» and its ↵", () => {
  test("a hidden hint leaves the flow (no room, no gap); the card no longer keeps its place", () => {
    const button = readFileSync(join(__dirname, "../../ui/Button.module.css"), "utf8");
    const rule = button.match(/\.keyHidden \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/position: absolute;/);
    expect(rule).toMatch(/visibility: hidden;/);
    expect(readFileSync(join(__dirname, "PermissionCard.module.css"), "utf8")).not.toMatch(/\.hintOff/);
  });

  test("↵ works: the hint is shown", () => {
    card("pnpm add better-sqlite3@11.3.0");
    expect(hintOf().dataset.buttonHint).toBe("");
    expect(hintOf().getAttribute("aria-hidden")).toBeNull();
    expect(screen.getByRole("button", { name: /Разрешить/ }).textContent).toBe("Разрешить↵");
  });

  test("hidden lines: the hint takes no room until they are opened", () => {
    card("echo a\nrm -rf ~/x");
    expect(hintOf().dataset.buttonHint).toBe("hidden");
    expect(hintOf().getAttribute("aria-hidden")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /^echo a/ }));
    expect(hintOf().dataset.buttonHint).toBe("");
  });

  // A row laid out the way Chromium does it: the command's box is `room` wide with the hint shown and
  // grows by the hint (9) and the button's gap (6) while it is hidden; `scrollWidth` is never below the
  // box; the text is 310 wide (a Range measures it).
  // `clientWidth` is rounded, a box and a text measure in fractions.
  const COMMAND = "pnpm add better-sqlite3@11.3.0";
  function layout({ text = 310, room = 300, hint = 9, gap = 6 } = {}) {
    const box = { room };
    const hidden = () => document.querySelector('[data-button-hint="hidden"]') != null;
    const isCmd = (el: HTMLElement) => el.textContent === COMMAND;
    const width = () => box.room + (hidden() ? hint + gap : 0);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return isCmd(this) ? Math.round(width()) : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return isCmd(this) ? Math.round(Math.max(text, width())) : 0;
    });
    const rect = (w: number) => ({ top: 0, bottom: 0, left: 0, right: w, width: w, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return rect(this.hasAttribute("data-button-hint") ? hint : isCmd(this) ? width() : 0);
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: Range) {
        return rect(this.startContainer.textContent === COMMAND ? text : 0);
      },
    });
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = computed(el, pseudo);
      if (el.tagName === "BUTTON") Object.defineProperty(style, "columnGap", { value: `${gap}px` });
      return style;
    });
    const resize = (room: number) => {
      box.room = room;
      for (let i = 0; i < 3; i++) act(() => observers.forEach((cb) => cb()));
    };
    return { resize };
  }
  afterEach(() => {
    delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  });

  test("a command cut by less than the hint stays cut once the hint gives its room back", () => {
    const { resize } = layout();
    card(COMMAND);
    // The first measure saw the hint shown: cut, so ↵ waits and the hint gives its room.
    expect(hintOf().dataset.buttonHint).toBe("hidden");
    // The command's box grew to 315 and fits now, but with the hint back it would not: it stays cut.
    resize(300);
    expect(hintOf().dataset.buttonHint).toBe("hidden");
    expect(screen.getByRole("button", { name: COMMAND })).toBeTruthy();
  });

  test("narrow, then wide: once the command and the hint fit, ↵ and its hint come back", () => {
    const { resize } = layout();
    card(COMMAND);
    expect(hintOf().dataset.buttonHint).toBe("hidden");
    resize(320);
    expect(hintOf().dataset.buttonHint).toBe("");
    expect(screen.queryByRole("button", { name: COMMAND })).toBeNull();
    resize(300);
    expect(hintOf().dataset.buttonHint).toBe("hidden");
  });

  test("fractional widths: a command on the edge does not flip as the hint comes and goes", () => {
    // 301 of text in a 300.4 box: cut. Without the hint the box is 315.65, rounded to 316.
    const { resize } = layout({ text: 301, room: 300.4, hint: 9.25, gap: 6 });
    card(COMMAND);
    expect(hintOf().dataset.buttonHint).toBe("hidden");
    resize(300.4);
    expect(hintOf().dataset.buttonHint).toBe("hidden");
  });
});

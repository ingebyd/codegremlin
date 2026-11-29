// POLISH-118: the hint tooltip opens above its «i» and goes below only when the window has no room above;
// horizontally it still stays inside the window.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createI18n } from "@/i18n";
import { HintIcon } from "./SettingsRows";

const TIP_W = 200;
const TIP_H = 40;
const ICON = 18;

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

let iconAt = { left: 400, top: 300 };

beforeEach(() => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-hint")) return rect(iconAt.left, iconAt.top, ICON, ICON);
    return rect(0, 0, TIP_W, TIP_H);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Opens the tooltip of a hint icon at `left`/`top` and returns the box it is placed in. */
function open(left: number, top: number): HTMLElement {
  iconAt = { left, top };
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <HintIcon>текст подсказки</HintIcon>
    </I18nextProvider>,
  );
  fireEvent.mouseEnter(screen.getByRole("button", { name: "Подсказка" }));
  return screen.getByRole("tooltip").parentElement!;
}

describe("hint tooltip placement", () => {
  test("stands above the icon by default, centred on it", () => {
    const box = open(400, 300);
    // 300 (icon top) - 6 (gap) - 40 (tooltip height).
    expect(box.style.top).toBe("254px");
    // 400 + 9 (half the icon) - 100 (half the tooltip).
    expect(box.style.left).toBe("309px");
    expect(box.style.visibility).toBe("");
  });

  test("goes below the icon when there is no room above", () => {
    const box = open(400, 30);
    // 30 - 6 - 40 < 8 (edge): below, at 30 + 18 (icon) + 6 (gap).
    expect(box.style.top).toBe("54px");
  });

  test("still stands above when only the bottom of the window is tight", () => {
    const box = open(400, 680);
    expect(box.style.top).toBe("634px");
  });

  test("the exact room above (8 from the top edge) is enough", () => {
    const box = open(400, 54);
    expect(box.style.top).toBe("8px");
  });

  test("horizontally stays inside the window at both edges", () => {
    expect(open(2, 300).style.left).toBe("8px");
    cleanup();
    expect(open(990, 300).style.left).toBe(`${1000 - TIP_W - 8}px`);
  });
});

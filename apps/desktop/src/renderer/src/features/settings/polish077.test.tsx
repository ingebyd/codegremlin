// POLISH-077: the «Одновременных запусков» menu is a short list, «по умолчанию (N)», 1, 2, 3, 4, 6, 8, the
// same for local and cloud connections; a stored limit not in it (16 from config.json) is its own item
// and stays selected; a pick reports the number or null. Settings dropdowns scroll a long list inside
// the menu, never the stroked panel itself (its ring is 1px past the edge and made both scroll bars).
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createI18n } from "@/i18n";
import { Menu } from "@/ui";
import { connectionsProps, CONNECTIONS } from "@/stand/screens/settings";
import { ConnectionsView } from "./connections/ConnectionsView";
import { Dropdown } from "./Dropdown";

const ui = (node: React.ReactNode) => <I18nextProvider i18n={createI18n("ru")}>{node}</I18nextProvider>;
const noop = () => {};

afterEach(cleanup);

const EXPANDED = new Set(["local", "anthropic"]);
function openLimit(region: string) {
  fireEvent.click(within(screen.getByRole("region", { name: region })).getByRole("button", { name: "Одновременных запусков" }));
  const menu = screen.getByRole("menu");
  const items = within(menu).getAllByRole("menuitem");
  return { menu, labels: items.map((i) => i.textContent), highlighted: items.find((i) => i.className.includes("highlighted"))?.textContent };
}

describe("run limit menu", () => {
  test("a local connection: default (2), then 1, 2, 3, 4, 6, 8; the default is highlighted", () => {
    render(ui(<ConnectionsView {...connectionsProps({ expanded: EXPANDED })} />));
    const { labels, highlighted } = openLimit("llama.app");
    expect(labels).toEqual(["по умолчанию (2)", "1", "2", "3", "4", "6", "8"]);
    expect(highlighted).toBe("по умолчанию (2)");
  });

  test("a cloud connection: the same list with default (8)", () => {
    render(ui(<ConnectionsView {...connectionsProps({ expanded: EXPANDED })} />));
    const { labels } = openLimit("Anthropic API");
    expect(labels).toEqual(["по умолчанию (8)", "1", "2", "3", "4", "6", "8"]);
  });

  test("a stored limit from the list is highlighted, no item added", () => {
    const conns = CONNECTIONS.map((c) => (c.id === "local" ? { ...c, maxConcurrent: 6, limit: 6 } : c));
    render(ui(<ConnectionsView {...connectionsProps({ connections: conns, expanded: EXPANDED })} />));
    const { labels, highlighted } = openLimit("llama.app");
    expect(labels).toEqual(["по умолчанию (2)", "1", "2", "3", "4", "6", "8"]);
    expect(highlighted).toBe("6");
  });

  test("a stored limit not in the list (16) is its own item, shown and highlighted, and kept unless another is picked", () => {
    const onLimit = vi.fn();
    const conns = CONNECTIONS.map((c) => (c.id === "anthropic" ? { ...c, maxConcurrent: 16, limit: 16 } : c));
    render(ui(<ConnectionsView {...connectionsProps({ connections: conns, expanded: EXPANDED, onLimit })} />));
    const region = screen.getByRole("region", { name: "Anthropic API" });
    expect(within(region).getByRole("button", { name: "Одновременных запусков" }).textContent).toBe("16");
    const { menu, labels, highlighted } = openLimit("Anthropic API");
    expect(labels).toEqual(["по умолчанию (8)", "1", "2", "3", "4", "6", "8", "16"]);
    expect(highlighted).toBe("16");
    // Closing the menu changes nothing.
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onLimit).not.toHaveBeenCalled();
    // A smaller stored value sits by size among the steps.
    cleanup();
    const five = CONNECTIONS.map((c) => (c.id === "local" ? { ...c, maxConcurrent: 5, limit: 5 } : c));
    render(ui(<ConnectionsView {...connectionsProps({ connections: five, expanded: EXPANDED })} />));
    expect(openLimit("llama.app").labels).toEqual(["по умолчанию (2)", "1", "2", "3", "4", "5", "6", "8"]);
  });

  test("picking an item reports its number, «по умолчанию» reports null, the stored 16 reports 16", () => {
    const onLimit = vi.fn();
    const conns = CONNECTIONS.map((c) => (c.id === "anthropic" ? { ...c, maxConcurrent: 16, limit: 16 } : c));
    render(ui(<ConnectionsView {...connectionsProps({ connections: conns, expanded: EXPANDED, onLimit })} />));
    openLimit("llama.app");
    fireEvent.click(screen.getByRole("menuitem", { name: "6" }));
    expect(onLimit).toHaveBeenLastCalledWith("local", 6);
    expect(screen.queryByRole("menu")).toBeNull();
    openLimit("Anthropic API");
    fireEvent.click(screen.getByRole("menuitem", { name: "по умолчанию (8)" }));
    expect(onLimit).toHaveBeenLastCalledWith("anthropic", null);
    openLimit("Anthropic API");
    fireEvent.click(screen.getByRole("menuitem", { name: "16" }));
    expect(onLimit).toHaveBeenLastCalledWith("anthropic", 16);
  });
});

describe("dropdown scrolling", () => {
  test("a settings dropdown scrolls its list, not the stroked menu panel", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, label: `model ${i}` }));
    render(ui(<Dropdown label="Модель" items={items} selected="m15" onSelect={noop}>model 15</Dropdown>));
    fireEvent.click(screen.getByRole("button", { name: "Модель" }));
    const menu = screen.getByRole("menu");
    expect(menu.getAttribute("data-stroke")).toBe("line-strong");
    const list = menu.firstElementChild as HTMLElement;
    expect(list.getAttribute("role")).toBeNull();
    expect(list.style.maxHeight).toBe("318px");
    expect(within(list).getAllByRole("menuitem")).toHaveLength(20);
    // The panel itself sets no height limit or overflow of its own.
    expect(menu.style.maxHeight).toBe("");
  });

  test("a menu without maxHeight keeps its items directly in the panel (session and mode menus)", () => {
    render(ui(<Menu items={[{ id: "a", label: "A" }]} onSelect={noop} />));
    const menu = screen.getByRole("menu");
    expect(menu.firstElementChild?.getAttribute("role")).toBe("menuitem");
  });

  test("arrow keys in a scrolling list bring the highlighted item into view; hovering does not scroll", () => {
    const scrolled: string[] = [];
    const orig = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    };
    try {
      const items = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, label: `model ${i}` }));
      render(ui(<Menu items={items} initialHighlight="m15" maxHeight={318} onSelect={noop} />));
      expect(scrolled).toEqual(["model 15"]);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
      expect(scrolled.at(-1)).toBe("model 16");
      fireEvent.pointerOver(screen.getByRole("menuitem", { name: "model 3" }), { clientX: 10, clientY: 100 });
      expect(scrolled).toHaveLength(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = orig;
    }
  });

  test("an arrow press back to the item the keys reached before scrolls to it again", () => {
    const scrolled: string[] = [];
    const orig = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    };
    try {
      const items = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, label: `model ${i}` }));
      render(ui(<Menu items={items} initialHighlight="m0" maxHeight={318} onSelect={noop} />));
      // Opened on m0; the pointer goes to the last row, then the arrow wraps back to m0.
      fireEvent.pointerOver(screen.getByRole("menuitem", { name: "model 19" }), { clientX: 10, clientY: 300 });
      fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
      expect(scrolled).toEqual(["model 0", "model 0"]);
    } finally {
      HTMLElement.prototype.scrollIntoView = orig;
    }
  });

  test("a row scrolled under a still pointer does not take the highlight from the keys; a real move does", () => {
    const onSelect = vi.fn();
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, label: `model ${i}` }));
    render(ui(<Menu items={items} initialHighlight="m5" maxHeight={318} onSelect={onSelect} />));
    const menu = screen.getByRole("menu");
    fireEvent.pointerMove(screen.getByRole("menuitem", { name: "model 5" }), { clientX: 10, clientY: 150 });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    // The list scrolled: another row is now under the same point.
    fireEvent.pointerOver(screen.getByRole("menuitem", { name: "model 4" }), { clientX: 10, clientY: 150 });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("m6");
    fireEvent.pointerMove(screen.getByRole("menuitem", { name: "model 4" }), { clientX: 12, clientY: 151 });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("m4");
  });

  test("a pointer resting on a separator or the padding does not take the highlight when a row scrolls under it", () => {
    const onSelect = vi.fn();
    const items = [{ id: "a", label: "A" }, { kind: "separator" as const, id: "sep" }, ...Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, label: `model ${i}` }))];
    render(ui(<Menu items={items} initialHighlight="m5" maxHeight={318} onSelect={onSelect} />));
    const menu = screen.getByRole("menu");
    // Over a row first, then the pointer moves onto the separator and rests there.
    fireEvent.pointerMove(screen.getByRole("menuitem", { name: "model 5" }), { clientX: 10, clientY: 150 });
    fireEvent.pointerMove(screen.getByRole("separator"), { clientX: 10, clientY: 40 });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.pointerOver(screen.getByRole("menuitem", { name: "model 0" }), { clientX: 10, clientY: 40 });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("m6");
    // The same on the panel's own padding.
    fireEvent.pointerMove(menu, { clientX: 2, clientY: 2 });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.pointerOver(screen.getByRole("menuitem", { name: "A" }), { clientX: 2, clientY: 2 });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("m7");
  });

  // jsdom lays nothing out, so the live check (polish-077-live/run.mjs) measures the scroll bars; this
  // keeps the styles that decide them: the stroked panel neither limits its height nor scrolls, the
  // list inside it scrolls vertically only and its rows do not shrink.
  test("styles: the panel does not scroll, the list does, vertically", () => {
    const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const rule = (text: string, selector: string) => text.match(new RegExp(`(^|\\n)${selector.replace(/[.>*]/g, "\\$&")} \\{([^}]*)\\}`))?.[2] ?? "";
    const dropdownMenu = rule(css("./Dropdown.module.css"), ".menu");
    expect(dropdownMenu).toContain("position: absolute");
    expect(dropdownMenu).not.toMatch(/overflow|max-height/);
    const menu = css("../../ui/Menu.module.css");
    expect(rule(menu, ".menu")).toContain("padding: 4px");
    expect(rule(menu, ".menu")).not.toMatch(/overflow|max-height/);
    expect(rule(menu, ".scroll")).toMatch(/overflow-x: hidden;[\s\S]*overflow-y: auto;/);
    expect(rule(menu, ".scroll > *")).toContain("flex: none");
  });
});

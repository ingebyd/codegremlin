import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Button, Dialog, IconButton, Keycap, Menu, SESSION_STATUSES, StatusSign, Toggle, Tooltip } from ".";

afterEach(cleanup);

describe("Button", () => {
  test("variant and size classes, stroke only on the regular button", () => {
    render(
      <>
        <Button variant="primary">a</Button>
        <Button>b</Button>
        <Button variant="ghost" size="xs">
          c
        </Button>
      </>,
    );
    const [a, b, c] = screen.getAllByRole("button");
    expect(a!.className).toMatch(/primary/);
    expect(a!.className).toMatch(/md/);
    expect(a!.dataset.stroke).toBeUndefined();
    expect(b!.dataset.stroke).toBe("line-strong");
    expect(c!.className).toMatch(/xs/);
    expect(a!.getAttribute("type")).toBe("button");
  });
});

describe("IconButton", () => {
  test("has an accessible name and a pressed state", () => {
    render(<IconButton icon={Pencil} label="Edit" active />);
    const b = screen.getByRole("button", { name: "Edit" });
    expect(b.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("StatusSign", () => {
  test("one mark per status, decorative unless labelled", () => {
    const { container } = render(
      <>
        {SESSION_STATUSES.map((s) => (
          <StatusSign key={s} status={s} />
        ))}
        <StatusSign status="error" label="error" />
      </>,
    );
    expect(SESSION_STATUSES).toEqual(["queued", "running", "waiting", "done", "error", "stopped"]);
    expect(container.querySelectorAll("[data-status]")).toHaveLength(7);
    expect(screen.getAllByRole("img", { hidden: false })).toHaveLength(1);
  });
});

describe("Keycap and Tooltip", () => {
  test("tooltip shows the shortcut in a compact keycap", () => {
    render(<Tooltip shortcut="⌘B">Pin</Tooltip>);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toBe("Pin⌘B");
    expect(tip.querySelector("kbd")!.className).toMatch(/compact/);
    render(<Keycap>⌘N</Keycap>);
    expect(screen.getByText("⌘N").dataset.stroke).toBe("line-strong");
  });
});

describe("Toggle", () => {
  test("is a switch that reports the next state", () => {
    function Host() {
      const [on, setOn] = useState(false);
      return <Toggle checked={on} onChange={setOn} label="Branch" />;
    }
    render(<Host />);
    const sw = screen.getByRole("switch", { name: "Branch" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(sw);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Menu", () => {
  const items = [
    { id: "rename", label: "Rename", icon: Pencil, shortcut: "↵" },
    { id: "stop", label: "Stop", disabled: true },
    { kind: "separator" as const, id: "sep" },
    { id: "delete", label: "Delete", icon: Trash2, danger: true },
  ];

  test("arrow keys skip disabled items, Enter picks, Escape closes", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<Menu items={items} onSelect={onSelect} onClose={onClose} />);
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(menu);
    expect(menu.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(menu.getAttribute("aria-activedescendant")).toBe(screen.getByRole("menuitem", { name: /Rename/ }).id);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(menu.getAttribute("aria-activedescendant")).toBe(screen.getByRole("menuitem", { name: /Delete/ }).id);
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("delete");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("rename");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  test("Enter does nothing when the highlighted item is disabled", () => {
    const onSelect = vi.fn();
    render(<Menu items={items} onSelect={onSelect} initialHighlight="stop" />);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("a click on a disabled item does nothing", () => {
    const onSelect = vi.fn();
    render(<Menu items={items} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop" }));
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    expect(onSelect).toHaveBeenCalledWith("delete");
  });
});

describe("Dialog focus", () => {
  test("Tab cycles inside the panel and focus returns to the opener on close", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open
          </button>
          {open && (
            <Dialog
              title="t"
              onClose={() => setOpen(false)}
              actions={
                <>
                  <Button>first</Button>
                  <Button>last</Button>
                  <Button style={{ display: "none" }}>hidden</Button>
                </>
              }
            />
          )}
        </>
      );
    }
    render(<Host />);
    const opener = screen.getByRole("button", { name: "open" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog");
    const first = screen.getByRole("button", { name: "first" });
    const last = screen.getByRole("button", { name: "last" });
    last.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe("Dialog", () => {
  test("sits at the design offset from the top, 250 unless given", () => {
    render(<Dialog title="Default" actions={null} onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Default" }).style.top).toBe("250px");
  });

  test("is modal, closes on Escape and on the scrim, not on the panel", () => {
    const onClose = vi.fn();
    render(<Dialog title="Delete?" description="Gone for good" actions={<Button>OK</Button>} onClose={onClose} top={270} />);
    const dialog = screen.getByRole("dialog", { name: "Delete?" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.style.top).toBe("270px");
    expect(document.activeElement).toBe(dialog);
    fireEvent.pointerDown(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

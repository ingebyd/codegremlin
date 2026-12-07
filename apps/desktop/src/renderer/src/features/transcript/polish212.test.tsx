// POLISH-212: «Скопировать картинку» on chat pictures. A right click on a tool's saved image (the thumbnail and the
// viewer) or an MCP result image opens a menu of one item; it sends the whole picture (its data, or the daemon's read by
// name) to main's `copyImage`; a note says it is copied, or that the picture is gone. English too.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { toolCallView } from "./model";
import { resetStepGroups } from "./StepGroup";
import { ToolCallRow } from "./ToolCallRow";
import { useOverlayStore } from "@/ui/overlays";

const PNG_DATA = "iVBORw0KGgo=";
const FULL_DATA = "iVBORw0KGgoAAAANSUhEUg==";
let copyImage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  copyImage = vi.fn(async () => ({ ok: true }));
  window.agent = { prefs: { save: vi.fn() }, copyImage } as unknown as AgentApi;
  resetStepGroups();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

const generated = (name: string, data?: string) =>
  toolCallView({
    name: "image_generate",
    args: { prompt: "a red fox in the snow", width: 512, height: 512 },
    status: "done",
    result: `Saved ${name} (512x512, seed 1234)`,
    images: [{ name, mimeType: "image/png", bytes: 8, ...(data ? { data } : {}) }],
  });

async function mount(node: ReactNode, lang: "ru" | "en" = "ru") {
  const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>{node}</DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open("s1");
  });
  await settle();
  return d;
}

async function pick(name: string) {
  await act(async () => {
    fireEvent.click(within(screen.getByTestId("image-menu")).getByRole("menuitem", { name }));
  });
  await settle();
}

test("the thumbnail's menu copies the whole picture; a note says so", async () => {
  await mount(<ToolCallRow call={generated("fox-1.png", PNG_DATA)} />);
  expect(screen.queryByTestId("image-menu")).toBeNull();
  fireEvent.contextMenu(screen.getByRole("button", { name: "Открыть картинку fox-1.png" }), { clientX: 40, clientY: 50 });
  const menu = screen.getByTestId("image-menu");
  expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Скопировать картинку"]);
  // The right click opens no viewer.
  expect(screen.queryByRole("dialog")).toBeNull();
  await pick("Скопировать картинку");
  expect(copyImage).toHaveBeenCalledWith("image/png", PNG_DATA);
  expect(screen.queryByTestId("image-menu")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Картинка скопирована");
});

test("in the viewer: the menu over the picture copies it; Escape closes the menu, not the viewer", async () => {
  await mount(<ToolCallRow call={generated("fox-2.png", PNG_DATA)} />);
  fireEvent.click(screen.getByRole("button", { name: "Открыть картинку fox-2.png" }));
  const dialog = screen.getByRole("dialog", { name: "fox-2.png" });
  fireEvent.contextMenu(within(dialog).getByRole("img"), { clientX: 200, clientY: 200 });
  // Inside the viewer, so its focus trap leaves the menu alone.
  expect(within(dialog).getByTestId("image-menu")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByTestId("image-menu")).toBeNull();
  expect(screen.getByRole("dialog", { name: "fox-2.png" })).toBeTruthy();

  fireEvent.contextMenu(within(dialog).getByRole("img"), { clientX: 200, clientY: 200 });
  await pick("Скопировать картинку");
  expect(copyImage).toHaveBeenCalledWith("image/png", PNG_DATA);
  expect(within(screen.getByRole("dialog")).getByRole("status").textContent).toBe("Картинка скопирована");
});

test("a picture the chat holds without data is read by name; one that is gone says so", async () => {
  const d = await mount(<ToolCallRow call={generated("fox-3.png")} />);
  // The thumbnail's read fails: the picture is shown as missing.
  const [first] = d.of("image.read");
  await d.push({ t: "error", reqId: first!.reqId, code: "image_not_found" } as never);
  await settle();
  const missing = screen.getByTestId("user-image-missing");

  // Copy reads it again by name: now it is there, the whole picture is copied.
  fireEvent.contextMenu(missing, { clientX: 10, clientY: 10 });
  await pick("Скопировать картинку");
  expect(screen.getByRole("status").textContent).toBe("Загружаем картинку…");
  const second = d.of("image.read")[1];
  expect(second).toMatchObject({ id: "s1", name: "fox-3.png" });
  await d.push({ t: "image", reqId: second!.reqId, id: "s1", name: "fox-3.png", mimeType: "image/png", data: FULL_DATA } as never);
  await settle();
  expect(copyImage).toHaveBeenCalledWith("image/png", FULL_DATA);
  expect(screen.getByRole("status").textContent).toBe("Картинка скопирована");

  // Gone for good: a clear message, nothing copied.
  copyImage.mockClear();
  cleanup();
  const d2 = await mount(<ToolCallRow call={generated("fox-4.png")} />);
  await d2.push({ t: "error", reqId: d2.of("image.read")[0]!.reqId, code: "image_not_found" } as never);
  await settle();
  fireEvent.contextMenu(screen.getByTestId("user-image-missing"), { clientX: 10, clientY: 10 });
  await pick("Скопировать картинку");
  const again = d2.of("image.read")[1];
  expect(again).toMatchObject({ id: "s1", name: "fox-4.png" });
  await d2.push({ t: "error", reqId: again!.reqId, code: "image_not_found" } as never);
  await settle();
  expect(copyImage).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toBe("Картинки fox-4.png больше нет: её удалили или её нельзя прочитать");
});

test("main refusing the picture: a failure note; an MCP result image has the menu too; English", async () => {
  copyImage.mockResolvedValueOnce({ ok: false, code: "unreadable" });
  const mcp = toolCallView({
    name: "mcp__charts__render",
    args: { id: "weekly" },
    status: "done",
    result: "ok",
    mcp: { server: "charts", tool: "render" },
    images: [{ mimeType: "image/png", data: PNG_DATA, bytes: 8 }],
  });
  await mount(<ToolCallRow call={mcp} />, "en");
  fireEvent.click(screen.getByRole("button", { name: /charts/ }));
  fireEvent.contextMenu(screen.getByRole("img", { name: "Image 1 of the result of render" }), { clientX: 5, clientY: 5 });
  await pick("Copy image");
  expect(copyImage).toHaveBeenCalledWith("image/png", PNG_DATA);
  expect(screen.getByRole("alert").textContent).toBe("Could not copy the image");

  fireEvent.contextMenu(screen.getByRole("img", { name: "Image 1 of the result of render" }), { clientX: 5, clientY: 5 });
  await pick("Copy image");
  expect(screen.getByRole("status").textContent).toBe("Image copied");
});

test("codex round 1: an MCP image with its data needs no daemon (the stand renders it without one)", async () => {
  const mcp = toolCallView({
    name: "mcp__charts__render",
    args: { id: "weekly" },
    status: "done",
    result: "ok",
    mcp: { server: "charts", tool: "render" },
    images: [{ mimeType: "image/png", data: PNG_DATA, bytes: 8 }],
  });
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <ToolCallRow call={mcp} defaultExpanded />
    </I18nextProvider>,
  );
  fireEvent.contextMenu(screen.getByRole("img", { name: "Image 1 of the result of render" }), { clientX: 5, clientY: 5 });
  await pick("Copy image");
  expect(copyImage).toHaveBeenCalledWith("image/png", PNG_DATA);
});

test("codex round 1: a copy still reading by name does not overwrite a later one; the browser hides under the menu", async () => {
  const d = await mount(
    <>
      <ToolCallRow call={generated("slow-1.png")} />
      <ToolCallRow call={generated("ready-1.png", PNG_DATA)} />
    </>,
  );
  const [read] = d.of("image.read");
  await d.push({ t: "error", reqId: read!.reqId, code: "image_not_found" } as never);
  await settle();
  // The first copy waits for its read; the second, picked after it, is copied at once.
  fireEvent.contextMenu(screen.getByTestId("user-image-missing"), { clientX: 10, clientY: 10 });
  expect(useOverlayStore.getState().count).toBe(1);
  await pick("Скопировать картинку");
  expect(useOverlayStore.getState().count).toBe(0);
  fireEvent.contextMenu(screen.getByRole("button", { name: "Открыть картинку ready-1.png" }), { clientX: 30, clientY: 30 });
  await pick("Скопировать картинку");
  expect(copyImage).toHaveBeenCalledTimes(1);
  // The first read comes later: nothing more is written, no note for it.
  const slow = d.of("image.read")[1];
  await d.push({ t: "image", reqId: slow!.reqId, id: "s1", name: "slow-1.png", mimeType: "image/png", data: FULL_DATA } as never);
  await settle();
  expect(copyImage).toHaveBeenCalledTimes(1);
  expect(copyImage).toHaveBeenLastCalledWith("image/png", PNG_DATA);
  expect(screen.getAllByRole("status").map((n) => n.textContent)).toEqual(["Картинка скопирована"]);
});

test("codex round 2: the picture a thumbnail shows (read by name) is copied as shown, nothing read again", async () => {
  const d = await mount(<ToolCallRow call={generated("shown-1.png")} />);
  const [read] = d.of("image.read");
  await d.push({ t: "image", reqId: read!.reqId, id: "s1", name: "shown-1.png", mimeType: "image/png", data: FULL_DATA } as never);
  await settle();
  fireEvent.contextMenu(screen.getByRole("button", { name: "Открыть картинку shown-1.png" }), { clientX: 10, clientY: 10 });
  await pick("Скопировать картинку");
  expect(d.of("image.read")).toHaveLength(1);
  expect(copyImage).toHaveBeenCalledWith("image/png", FULL_DATA);
});

test("codex round 2: clipboard writes go one after another, in the order asked", async () => {
  let finishFirst!: (r: { ok: true }) => void;
  const order: string[] = [];
  copyImage.mockImplementationOnce(async (_m: string, data: string) => {
    order.push(`start ${data}`);
    await new Promise<{ ok: true }>((r) => (finishFirst = r));
    order.push(`end ${data}`);
    return { ok: true };
  });
  copyImage.mockImplementation(async (_m: string, data: string) => {
    order.push(`write ${data}`);
    return { ok: true };
  });
  await mount(
    <>
      <ToolCallRow call={generated("first-1.png", PNG_DATA)} />
      <ToolCallRow call={generated("second-1.png", FULL_DATA)} />
    </>,
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: "Открыть картинку first-1.png" }), { clientX: 10, clientY: 10 });
  await pick("Скопировать картинку");
  fireEvent.contextMenu(screen.getByRole("button", { name: "Открыть картинку second-1.png" }), { clientX: 10, clientY: 10 });
  await pick("Скопировать картинку");
  expect(order).toEqual([`start ${PNG_DATA}`]);
  await act(async () => finishFirst({ ok: true }));
  await settle();
  expect(order).toEqual([`start ${PNG_DATA}`, `end ${PNG_DATA}`, `write ${FULL_DATA}`]);
});

test("codex round 2: focus leaving the menu (Tab in the viewer) closes it", async () => {
  await mount(<ToolCallRow call={generated("tab-1.png", PNG_DATA)} />);
  fireEvent.click(screen.getByRole("button", { name: "Открыть картинку tab-1.png" }));
  const dialog = screen.getByRole("dialog", { name: "tab-1.png" });
  fireEvent.contextMenu(within(dialog).getByRole("img"), { clientX: 200, clientY: 200 });
  const menu = screen.getByRole("menu");
  expect(document.activeElement).toBe(menu);
  const close = within(dialog).getByRole("button", { name: "Закрыть" });
  act(() => close.focus());
  expect(screen.queryByTestId("image-menu")).toBeNull();
  expect(screen.getByRole("dialog", { name: "tab-1.png" })).toBeTruthy();
});

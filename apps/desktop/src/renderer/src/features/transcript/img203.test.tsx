// IMG-203: an `image_generate` result in the chat. The image it saved in the session shows as a thumbnail under the
// row while the row is closed; a click opens the viewer; an image the snapshot sent without data is read by name
// (`image.read`); MCP images without a name stay in the expanded part as before; English. No «to canvas» action (user
// decision 2026-12-07).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { toolCallView } from "./model";
import { resetStepGroups, StepGroup } from "./StepGroup";
import type { StepGroupItem } from "./steps";
import { ToolCallRow } from "./ToolCallRow";

const PNG_DATA = "iVBORw0KGgo=";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  window.agent = { prefs: { save: vi.fn() } } as unknown as AgentApi;
  resetStepGroups();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

const generated = (data?: string) =>
  toolCallView({
    name: "image_generate",
    args: { prompt: "a red fox in the snow", width: 512, height: 512 },
    status: "done",
    result: "Saved fox-1234.png (512x512, seed 1234)",
    images: [{ name: "fox-1234.png", mimeType: "image/png", bytes: 8, ...(data ? { data } : {}) }],
  });

async function mount(node: ReactNode, lang: "ru" | "en" = "ru") {
  const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        {node}
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open("s1");
  });
  await settle();
  return d;
}

test("a thumbnail under the closed row; a click opens the viewer; the row's own output stays folded", async () => {
  await mount(<ToolCallRow call={generated(PNG_DATA)} />);
  const head = screen.getByRole("button", { name: /image_generate/ });
  expect(head.getAttribute("aria-expanded")).toBe("false");
  const thumb = screen.getByRole("img", { name: "Картинка fox-1234.png" });
  expect(thumb.getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
  expect(screen.queryByText("Saved fox-1234.png (512x512, seed 1234)")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Открыть картинку fox-1234.png" }));
  const dialog = screen.getByRole("dialog", { name: "fox-1234.png" });
  expect(dialog.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();

  // Opened, the row shows its output; the image is not drawn a second time.
  fireEvent.click(head);
  expect(screen.getByText("Saved fox-1234.png (512x512, seed 1234)")).toBeTruthy();
  expect(screen.getAllByRole("img", { name: "Картинка fox-1234.png" })).toHaveLength(1);
});

test("an image the snapshot sent without data is read by name", async () => {
  const d = await mount(<ToolCallRow call={generated()} />);
  const [read] = d.of("image.read");
  expect(read).toMatchObject({ id: "s1", name: "fox-1234.png" });
  expect(screen.getByText("Загрузка картинки…")).toBeTruthy();
  await d.push({ t: "image", reqId: read!.reqId, id: "s1", name: "fox-1234.png", mimeType: "image/png", data: PNG_DATA });
  await settle();
  expect(screen.getByRole("img", { name: "Картинка fox-1234.png" }).getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
});

test("MCP images without a name stay in the expanded part; English", async () => {
  const mcp = toolCallView({
    name: "mcp__charts__render",
    args: { id: "weekly" },
    status: "done",
    result: "ok",
    mcp: { server: "charts", tool: "render" },
    images: [{ mimeType: "image/png", data: PNG_DATA, bytes: 8 }],
  });
  await mount(
    <>
      <ToolCallRow call={mcp} />
      <ToolCallRow call={generated(PNG_DATA)} />
    </>,
    "en",
  );
  expect(document.querySelectorAll("[data-saved-images]")).toHaveLength(1);
  expect(screen.queryByRole("img", { name: "Image 1 of the result of render" })).toBeNull();
  expect(screen.getByRole("img", { name: "Image fox-1234.png" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /charts/ }));
  expect(screen.getByRole("img", { name: "Image 1 of the result of render" })).toBeTruthy();
});

test("codex round 1: in a closed step group (the chat's default) the image shows under the group, once", async () => {
  const read = toolCallView({ name: "read", args: { path: "brief.md" }, status: "done", result: "brief" });
  const group: StepGroupItem = {
    kind: "steps",
    key: "g1",
    steps: [
      { kind: "tool", key: "t1", call: read },
      { kind: "tool", key: "t2", call: generated(PNG_DATA) },
    ],
    live: false,
    stateKey: "s1:g1",
    counts: [{ kind: "read", count: 1 }],
  };
  await mount(<StepGroup group={group} />);
  const head = screen.getAllByRole("button").find((b) => b.getAttribute("aria-expanded") === "false")!;
  expect(screen.queryByRole("button", { name: /image_generate/ })).toBeNull();
  expect(screen.getByRole("img", { name: "Картинка fox-1234.png" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "На холст" })).toBeNull();
  // Opened: the image is under its row, not twice.
  fireEvent.click(head);
  expect(screen.getByRole("button", { name: /image_generate/ })).toBeTruthy();
  expect(screen.getAllByRole("img", { name: "Картинка fox-1234.png" })).toHaveLength(1);
});

// POLISH-180: the composer's pictures as Claude Code shows them. A thumbnail alone (its name in the tooltip and the
// labels), «×» only on hover or keyboard focus, a mark for a model without vision; a click opens the picture in the
// viewer over the whole window (Escape, the backdrop and «×» close it, focus comes back to the thumbnail). The
// transcript's thumbnails open the same viewer.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { ModelInfo } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { UserMessage } from "@/features/transcript/TranscriptView";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { useAttachmentsStore } from "./attachments";
import { useSessionDrafts } from "./draft";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { useQueueStore } from "./queue";
import { SessionComposer } from "./SessionComposer";

const css = readFileSync(resolve(import.meta.dirname, "Composer.module.css"), "utf8");
const rule = (selector: string) => css.match(new RegExp(`(^|\\n)${selector.replace(/[.:()]/g, "\\$&")} \\{([^}]*)\\}`))?.[2] ?? "";

const PNG_DATA = "iVBORw0KGgo=";
const png = (name = "image.png") => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: "image/png" });

beforeEach(() => {
  useQueueStore.setState({ queues: {} });
  useSessionDrafts.setState({ drafts: {} });
  useAttachmentsStore.setState({ newSession: [], sessions: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

const model = (vision: boolean): ModelInfo => ({ id: "qwen3.8-27b", contextWindow: 32_768, capabilities: { vision } });

async function setup({ vision = true, lang = "ru" as "ru" | "en" } = {}) {
  vi.stubGlobal("ResizeObserver", undefined);
  window.agent = { prefs: { save: vi.fn() } } as unknown as AgentApi;
  const d = new FakeDaemon({ sessions: [session({ id: "s1" })], models: [model(vision)] });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <SessionComposer sessionId="s1" />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  fireEvent.paste(document.querySelector("textarea")!, { clipboardData: { files: [png("shot.png")] } });
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });
  return d;
}

const chip = () => screen.getByTestId("composer-image-chip");
const thumb = () => screen.getByRole("button", { name: "Открыть картинку shot.png" });

describe("the thumbnail", () => {
  test("shows no name: the name is in the tooltip and the labels", async () => {
    await setup();
    expect(chip().textContent).toBe("");
    expect(thumb().getAttribute("title")).toBe("shot.png");
    expect(within(chip()).getByRole("img", { name: "Картинка shot.png" }).getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
    expect(within(chip()).getByRole("button", { name: "Убрать картинку shot.png" })).toBeTruthy();
  });

  test("64 tall in its proportions, a zoom-in cursor; «×» shows only on hover or keyboard focus", () => {
    expect(rule(".imageThumb")).toMatch(/height: 64px;/);
    expect(rule(".imageThumb")).toMatch(/width: auto;/);
    // A panorama or a long screenshot past the width limits is shown whole, not cropped.
    expect(rule(".imageThumb")).toMatch(/object-fit: contain;/);
    expect(rule(".imageOpen")).toMatch(/cursor: zoom-in;/);
    expect(rule(".imageRemove")).toMatch(/opacity: 0;/);
    expect(rule(".imageRemove")).toMatch(/pointer-events: none;/);
    expect(rule(".imageChip:hover .imageRemove,\n.imageChip:has(:focus-visible) .imageRemove")).toMatch(/opacity: 1;/);
  });

  test("«×» removes the picture", async () => {
    await setup();
    fireEvent.click(screen.getByRole("button", { name: "Убрать картинку shot.png" }));
    expect(screen.queryByTestId("composer-image-chip")).toBeNull();
  });

  test("a model without vision puts a mark with a tooltip on it, in both languages", async () => {
    await setup({ vision: false });
    const mark = within(chip()).getByRole("img", { name: "Модель не видит картинки" });
    expect(mark.getAttribute("title")).toBe("Модель не видит картинки. Сообщение уйдёт, но модель получит вместо картинки строку о ней");
    cleanup();
    useAttachmentsStore.setState({ newSession: [], sessions: {} });
    await setup({ vision: false, lang: "en" });
    expect(within(chip()).getByRole("img", { name: "The model cannot see images" }).getAttribute("title")).toBe(
      "The model cannot see images. The message is sent, but the model gets a line about the image instead of the image",
    );
  });
});

describe("the viewer", () => {
  test("a click opens the picture over the whole window; Escape closes it and focus comes back", async () => {
    await setup();
    fireEvent.click(thumb());
    const dialog = screen.getByRole("dialog", { name: "shot.png" });
    // Over the window, not inside the composer's box.
    expect(dialog.parentElement).toBe(document.body);
    expect(screen.getByTestId("composer-frame").contains(dialog)).toBe(false);
    expect(within(dialog).getByRole("img", { name: "Картинка shot.png" }).getAttribute("src")).toBe(`data:image/png;base64,${PNG_DATA}`);
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Закрыть" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb());
    // The picture stays in the draft.
    expect(screen.getByTestId("composer-image-chip")).toBeTruthy();
  });

  test("a click on the backdrop closes it, a click on the picture does not; «×» closes it", async () => {
    await setup();
    fireEvent.click(thumb());
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("img"));
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.click(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb());
    fireEvent.click(thumb());
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb());
  });

  test("a press on the picture keeps focus in the viewer; files dropped on it do not reach the draft", async () => {
    await setup();
    fireEvent.click(thumb());
    const dialog = screen.getByRole("dialog");
    // A prevented mousedown is what keeps the browser from taking focus off «×».
    expect(fireEvent.mouseDown(within(dialog).getByRole("img"))).toBe(false);
    expect(fireEvent.mouseDown(dialog)).toBe(false);
    expect(fireEvent.mouseDown(within(dialog).getByRole("button", { name: "Закрыть" }))).toBe(true);
    const files = { types: ["Files"], files: [png("other.png")], dropEffect: "copy" };
    fireEvent.dragEnter(dialog, { dataTransfer: files });
    expect(screen.getByTestId("composer-frame").className).not.toContain("dropTarget");
    expect(fireEvent.drop(dialog, { dataTransfer: files })).toBe(false);
    await act(async () => {
      for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getAllByTestId("composer-image-chip").map((c) => c.dataset.name)).toEqual(["shot.png"]);
  });

  test("focus taken under the viewer comes back to it; Escape closes it wherever focus is", async () => {
    await setup();
    fireEvent.click(thumb());
    const close = screen.getByRole("button", { name: "Закрыть" });
    // A field under the backdrop that focuses itself on an update.
    act(() => document.querySelector("textarea")!.focus());
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb());
  });

  test("the backdrop is not a window drag region", () => {
    const viewerCss = readFileSync(resolve(import.meta.dirname, "../../ui/ImageViewer.module.css"), "utf8");
    expect(viewerCss.match(/\n\.viewer \{([^}]*)\}/)?.[1]).toMatch(/-webkit-app-region: no-drag;/);
  });

  test("the transcript's thumbnails open the same viewer", async () => {
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
    render(
      <I18nextProvider i18n={createI18n("en")}>
        <DaemonProvider client={d.client}>
          <UserMessage text="look" images={[{ name: "sent.png", mimeType: "image/png", bytes: 8, data: PNG_DATA }]} />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    const open = screen.getByRole("button", { name: "Open image sent.png" });
    fireEvent.click(open);
    const dialog = screen.getByTestId("image-viewer");
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.getAttribute("aria-label")).toBe("sent.png");
    fireEvent.click(dialog);
    expect(screen.queryByTestId("image-viewer")).toBeNull();
    expect(document.activeElement).toBe(open);
  });
});

// DES-145: «PNG» and «PDF» in the preview's toolbar ask main to save the page at the switch's width; a cancel says
// nothing, a save says where, an error says why; the buttons wait for the page and for an export under way; ru, en.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import { settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import type { AgentApi, HtmlExportResult, HtmlPreviewApi } from "../../../../shared/api";
import { EXPORT_NOTE_MS, HtmlPreviewTab, PREVIEW_WIDTHS } from "./HtmlPreviewTab";

const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;

function fakeApi(answer: () => Promise<HtmlExportResult>) {
  return {
    stat: vi.fn(async () => ({ ok: true as const, path: "/p/deck.html", size: 10, mtimeMs: 1 })),
    read: vi.fn(async () => ({ ok: true as const, path: "/p/deck.html", size: 10, mtimeMs: 1, url: "gremlin-preview://t/" })),
    openInBrowser: vi.fn(async () => true),
    reveal: vi.fn(async () => true),
    export: vi.fn(answer),
  } satisfies HtmlPreviewApi;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agent;
});

async function mount(api: HtmlPreviewApi, lng = ru) {
  window.agent = { htmlPreview: api } as unknown as AgentApi;
  render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "deck.html" }} />, lng));
  await settle();
}

describe("export", () => {
  test("«PNG» saves at the switch's width and says where; the note goes after a while", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = fakeApi(async () => ({ ok: true, path: "/p/deck.png" }));
    await mount(api);
    fireEvent.click(screen.getByRole("radio", { name: "Телефон" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Сохранить картинку PNG" })));
    await settle();
    expect(api.export).toHaveBeenCalledWith("s1", "deck.html", "png", PREVIEW_WIDTHS.phone);
    expect(screen.getByRole("status").textContent).toBe("Сохранено: deck.png");
    await act(async () => vi.advanceTimersByTimeAsync(EXPORT_NOTE_MS + 10));
    expect(screen.queryByRole("status")).toBeNull();
  });

  test("icon buttons with tooltips, like the rest of the toolbar; the width switch in English", async () => {
    await mount(fakeApi(async () => ({ ok: false, code: "canceled" })), en);
    for (const name of ["Save as a PNG image", "Save as a PDF document (a page per slide for slides)"]) {
      const b = screen.getByRole("button", { name });
      expect(b.getAttribute("title")).toBe(name);
      expect(b.textContent).toBe("");
      expect(b.querySelector("svg")).not.toBeNull();
    }
    expect(screen.getAllByRole("radio").map((r) => r.getAttribute("title"))).toEqual(["Phone", "Tablet", "Desktop"]);
  });

  test("«PDF» at the desktop width; a cancel says nothing", async () => {
    const api = fakeApi(async () => ({ ok: false, code: "canceled" }));
    await mount(api);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Сохранить документ PDF (у слайдов страница на слайд)" })));
    await settle();
    expect(api.export).toHaveBeenCalledWith("s1", "deck.html", "pdf", PREVIEW_WIDTHS.desktop);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("an error says why, in English too; a failed call is a render error", async () => {
    const api = fakeApi(async () => ({ ok: false, code: "write_failed" }));
    await mount(api, en);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save as a PNG image" })));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Cannot write the file: check the folder and its permissions");
    api.export.mockImplementationOnce(async () => {
      throw new Error("ipc");
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save as a PNG image" })));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Cannot render the page to save it");
  });

  test("the buttons wait while an export is under way", async () => {
    let finish: (r: HtmlExportResult) => void = () => {};
    const api = fakeApi(() => new Promise((r) => (finish = r)));
    await mount(api);
    const png = screen.getByRole("button", { name: "Сохранить картинку PNG" });
    await act(async () => fireEvent.click(png));
    expect(screen.getByRole("status").textContent).toBe("Сохраняю PNG…");
    expect((png as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /PDF/ }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish({ ok: false, code: "outside" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Не удалось сохранить: файл вне рабочей папки сессии");
    expect((png as HTMLButtonElement).disabled).toBe(false);
  });
});

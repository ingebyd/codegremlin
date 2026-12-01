// @vitest-environment node
// DES-145: the export's hidden window is never taken for the app's window (the Dock, a notification, a second launch).
import { describe, expect, test, vi } from "vitest";

const all: object[] = [];
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => all } }));

describe("app windows", () => {
  test("a hidden helper is left out", async () => {
    const { appWindows, markHelperWindow } = await import("./appWindows");
    const main = {};
    const helper = {};
    all.push(helper, main);
    markHelperWindow(helper as never);
    expect(appWindows()).toEqual([main]);
  });
});

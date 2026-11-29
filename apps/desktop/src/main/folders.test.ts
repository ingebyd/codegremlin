// @vitest-environment node
// The folder dialog handler: app window only, sheet on the sender's window.
import { beforeEach, expect, test, vi } from "vitest";

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const showOpenDialog = vi.fn();
const fakeWindow = { id: 1 };

vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  dialog: { showOpenDialog: (...args: unknown[]) => showOpenDialog(...args) },
  BrowserWindow: { fromWebContents: () => fakeWindow },
  nativeTheme: {},
  shell: {},
}));

const { registerFolderHandlers } = await import("./folders");
const { IPC } = await import("../shared/api");

const fromApp = { sender: {}, senderFrame: { url: "http://localhost:5173/" } };
const fromElsewhere = { sender: {}, senderFrame: { url: "https://example.com/" } };

beforeEach(() => {
  handlers.clear();
  showOpenDialog.mockReset();
  registerFolderHandlers("http://localhost:5173");
});

test("pick folder: a sheet on the window, the folder or null", async () => {
  showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/Users/me/dev/x"] });
  await expect(handlers.get(IPC.pickFolder)!(fromApp, "/Users/me")).resolves.toBe("/Users/me/dev/x");
  expect(showOpenDialog).toHaveBeenCalledWith(fakeWindow, { properties: ["openDirectory", "createDirectory"], defaultPath: "/Users/me" });

  showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  await expect(handlers.get(IPC.pickFolder)!(fromApp, 42)).resolves.toBeNull();
  expect(showOpenDialog).toHaveBeenLastCalledWith(fakeWindow, { properties: ["openDirectory", "createDirectory"], defaultPath: undefined });
});

test("other documents get no dialog", async () => {
  await expect(handlers.get(IPC.pickFolder)!(fromElsewhere)).rejects.toThrow();
  expect(showOpenDialog).not.toHaveBeenCalled();
});

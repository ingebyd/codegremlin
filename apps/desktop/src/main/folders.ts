// Folder of a new session (DESIGN-SPEC 7.6, 11.1): the system «open folder» dialog. For the app
// window only, like the daemon address.
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { IPC } from "../shared/api";
import { isAppUrl } from "./window";

export function registerFolderHandlers(rendererUrl: string | undefined): void {
  const assertApp = (event: IpcMainInvokeEvent) => {
    const url = event.senderFrame?.url;
    if (!url || !isAppUrl(url, rendererUrl)) throw new Error("folders are for the app window only");
  };

  ipcMain.handle(IPC.pickFolder, async (event, defaultPath: unknown) => {
    assertApp(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: typeof defaultPath === "string" && defaultPath ? defaultPath : undefined,
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

}

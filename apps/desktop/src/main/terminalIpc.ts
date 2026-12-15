// IPC of the «Терминал» tab (PANEL-094): the app's own page opens shells, types into them, resizes and closes
// them; a window that closes, crashes or loads a page again takes its shells with it.
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/api";
import type { TerminalManager, TerminalOwner } from "./terminals";

type FromAppPage = (event: Pick<IpcMainEvent, "senderFrame">) => boolean;

export function registerTerminalHandlers(terminals: TerminalManager, fromAppPage: FromAppPage): void {
  const watched = new Set<number>();
  const ownerOf = (sender: WebContents): TerminalOwner => {
    if (!watched.has(sender.id)) {
      watched.add(sender.id);
      const id = sender.id;
      const end = () => terminals.closeOwner(id);
      sender.once("destroyed", () => {
        watched.delete(id);
        end();
      });
      sender.on("render-process-gone", end);
      // A reload or another page: the page that knew these shells is gone.
      sender.on("did-start-navigation", (details) => {
        if (details.isMainFrame && !details.isSameDocument) end();
      });
    }
    return { id: sender.id, isDestroyed: () => sender.isDestroyed(), send: (channel, ...args) => sender.send(channel, ...args) };
  };

  ipcMain.handle(IPC.terminalOpen, (event: IpcMainInvokeEvent, sessionId: unknown, cols: unknown, rows: unknown) => {
    if (!fromAppPage(event)) throw new Error("terminals are for the app window only");
    return terminals.open(ownerOf(event.sender), sessionId, cols, rows);
  });
  ipcMain.on(IPC.terminalWrite, (event, id: unknown, data: unknown) => {
    if (fromAppPage(event)) terminals.write(ownerOf(event.sender), id, data);
  });
  ipcMain.on(IPC.terminalAck, (event, id: unknown, count: unknown) => {
    if (fromAppPage(event)) terminals.ack(ownerOf(event.sender), id, count);
  });
  ipcMain.on(IPC.terminalResize, (event, id: unknown, cols: unknown, rows: unknown) => {
    if (fromAppPage(event)) terminals.resize(ownerOf(event.sender), id, cols, rows);
  });
  ipcMain.handle(IPC.terminalCloseSession, (event: IpcMainInvokeEvent, sessionId: unknown) => {
    if (!fromAppPage(event)) throw new Error("terminals are for the app window only");
    return terminals.closeSession(sessionId);
  });
  ipcMain.on(IPC.terminalClose, (event, id: unknown) => {
    if (fromAppPage(event)) terminals.close(ownerOf(event.sender), id);
  });
}

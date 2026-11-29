import type { ReactNode } from "react";
import s from "./AppShell.module.css";
import { WindowLights } from "./chrome";

export interface AppShellProps {
  /** Left column, 264 wide, on the window background. */
  sidebar?: ReactNode;
  /**
   * The sidebar column folds to nothing and the chat card slides over its place (GUI-017). The
   * sidebar stays mounted, so its tree is not rebuilt; while folded it is inert and hidden.
   */
  sidebarCollapsed?: boolean;
  /** Middle column: the chat card. Takes the remaining width. */
  chat: ReactNode;
  /** Right column, 320 wide by default. Absent while the panel is closed. */
  rightPanel?: ReactNode;
  /** Width of the right column when the user resized it (GUI-015). */
  rightPanelWidth?: number;
}

/** The three columns of the main window. Contents come from the feature folders. */
export function AppShell({ sidebar, sidebarCollapsed = false, chat, rightPanel, rightPanelWidth }: AppShellProps) {
  return (
    <div className={s.window} data-sidebar={sidebarCollapsed ? "collapsed" : "expanded"}>
      {sidebar != null && (
        <aside className={s.sidebar} inert={sidebarCollapsed} aria-hidden={sidebarCollapsed || undefined}>
          <div className={s.sidebarBody}>{sidebar}</div>
        </aside>
      )}
      <main className={s.chat}>{chat}</main>
      {rightPanel != null && (
        <aside className={s.rightPanel} style={rightPanelWidth !== undefined ? { width: rightPanelWidth } : undefined}>
          {rightPanel}
        </aside>
      )}
      <WindowLights />
    </div>
  );
}

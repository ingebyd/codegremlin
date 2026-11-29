// Chat card (DESIGN-SPEC 4, 5, 7): header row, transcript, composer. GUI-009 owns the frame and the
// order of the slots; the header content is GUI-012, the transcript GUI-013, the composer GUI-014,
// the banner under the header GUI-015.
import type { CSSProperties, ReactNode } from "react";
import { Card } from "@/shell/Card";
import s from "./ChatCard.module.css";

/** Padding of the chat header row in design.pen: [0, 12, 0, 20], gap 10. */
const HEADER_STYLE = { padding: "0 12px 0 20px", gap: 10 } as const;

export interface ChatCardProps {
  /** Header row content: title, branch, menu, panel button. */
  header?: ReactNode;
  /** Strip right under the header (no connection to the daemon, DESIGN-SPEC 9.3). */
  banner?: ReactNode;
  transcript?: ReactNode;
  composer?: ReactNode;
  /** Header row padding and gap when it differs (sidebar collapsed: [0, 12], GUI-012). */
  headerStyle?: CSSProperties;
  /** No connection to the daemon (DESIGN-SPEC 9.3): the transcript at 0.6, as on screen 16. */
  offline?: boolean;
}

export function ChatCard({ header, banner, transcript, composer, headerStyle = HEADER_STYLE, offline }: ChatCardProps) {
  return (
    <Card header={header ?? null} headerStyle={headerStyle}>
      {banner}
      <div className={s.transcript} data-offline={offline || undefined}>
        {transcript}
      </div>
      {composer != null && <div className={s.composer}>{composer}</div>}
    </Card>
  );
}

/** Session title in the header row: 14, weight 500. */
export function ChatTitle({ children }: { children: ReactNode }) {
  return <span className={s.title}>{children}</span>;
}

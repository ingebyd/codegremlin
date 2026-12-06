// `canvas_show` of the daemon (CNV-171): the agent asks to show a canvas, and the window opens the right panel on
// «Холст» with that canvas, also after the user closed the panel. Only for the open session, as `design_show`
// (`DesignShow.tsx`): another session's ask would replace what the user looks at.
import { useEffect, useRef } from "react";
import { useDaemonState } from "@code-gremlin/client/react";
import { useOpenSessionId } from "@/app/openSession";
import { panelActions } from "@/features/right-panel/panelStore";

export function CanvasShowListener() {
  const ask = useDaemonState((st) => st.canvasShow);
  const openId = useOpenSessionId();
  // The ask already handled (or there when the window loaded): each `seq` opens once.
  const seen = useRef<number | null>(ask?.seq ?? null);
  useEffect(() => {
    if (!ask || ask.seq === seen.current) return;
    seen.current = ask.seq;
    if (ask.sessionId === openId) panelActions.showCanvas({ sessionId: ask.sessionId, path: ask.path });
  }, [ask, openId]);
  return null;
}

// `design_show` of the daemon (DES-144): the agent asks to show a drawing, and the window opens the right panel on
// «Просмотр» of that file, also after the user closed the panel. Only for the open session: another session's ask
// would replace what the user looks at; its card in the transcript still opens it.
import { useEffect, useRef } from "react";
import { useDaemonState } from "@code-gremlin/client/react";
import { useOpenSessionId } from "@/app/openSession";
import { panelActions } from "@/features/right-panel/panelStore";

export function DesignShowListener() {
  const ask = useDaemonState((st) => st.designShow);
  const openId = useOpenSessionId();
  // The ask already handled (or there when the window loaded): each `seq` opens once.
  const seen = useRef<number | null>(ask?.seq ?? null);
  useEffect(() => {
    if (!ask || ask.seq === seen.current) return;
    seen.current = ask.seq;
    if (ask.sessionId === openId) panelActions.showPreview({ sessionId: ask.sessionId, path: ask.path });
  }, [ask, openId]);
  return null;
}

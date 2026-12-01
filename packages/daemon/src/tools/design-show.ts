// `design_show` (DES-144, «Рисование»): after writing or editing a drawing, the model opens it in the right panel's
// preview of every client of the session. The path must be a `.html` / `.htm` file inside the session's drawings root
// (`design-path.ts`: the working folder; a chat's `<GREMLIN_HOME>/designs/<id>`); the daemon broadcasts `designShow`.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { DesignPathError } from "../design-path.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const DESIGN_SHOW_TOOL = "design_show";

/** What the tool needs from the session manager. */
export interface DesignShowHost {
  /**
   * Checks `path` against session `sessionId`'s drawings root and, when it is a drawing there, tells the clients to
   * show it. Resolves the real path, or the reason it was refused.
   */
  showDesign(sessionId: string, path: string): Promise<{ ok: true; path: string; root: string } | { ok: false; code: DesignPathError }>;
}

const params = Type.Object({
  path: Type.String({ description: "The HTML file to show: relative to the working folder (a chat: its drawings folder), or absolute inside it" }),
});

/** What the model reads when the path is refused. */
const REFUSED: Record<DesignPathError, string> = {
  session_unknown: "this session has no folder to show drawings from",
  outside: "the file is outside the session's folder; write the drawing inside it",
  not_html: "only a .html or .htm file can be shown",
  missing: "no such file; write it first",
};

/** The `design_show` tool bound to session `sessionId`. */
export function createDesignShowTool(host: DesignShowHost, sessionId: string): AgentTool<typeof params, { path: string }> {
  return {
    name: DESIGN_SHOW_TOOL,
    label: "Show design",
    description:
      "Open an HTML drawing (a page, prototype, slides, an SVG diagram in .html) in the user's preview panel. " +
      "Call it after you write or edit the file, once per drawing; it opens the panel again if the user closed it.",
    parameters: params,
    executionMode: "sequential",
    async execute(_toolCallId, args, signal) {
      throwIfAborted(signal);
      const r = await host.showDesign(sessionId, args.path);
      if (!r.ok) throw new Error(`design_show: ${REFUSED[r.code]}`);
      return textResult(`Shown in the preview: ${args.path}`, { path: r.path });
    },
  };
}

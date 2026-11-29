// POLISH-079 stand screens: the selection bar (screen 8) and the reply field (screen 9) over the
// transcript of screen 1. The selected paragraph is marked with the same CSS highlight the app keeps
// while the field is open; the bar and the field stand where design.pen draws them (in the app they
// center on the selection, see SelectionLayer). The chip parts show (POLISH-080 turns them on in the
// app); the microphone is not built (no voice input), its place is left out of the check.
import { useLayoutEffect, type ReactNode } from "react";
import { ChatCard } from "@/features/chat/ChatCard";
import { RightPanel } from "@/features/right-panel/RightPanel";
import { TranscriptView } from "@/features/transcript";
import { QuoteReply, SelectionToolbar } from "@/features/transcript/SelectionMenu";
import { AppShell } from "@/shell/AppShell";
import { Patch, previewRect } from "../Patch";
import type { StandScreen } from "../types";
import { screen1Items } from "./transcript";

const noop = () => {};
const PARAGRAPH = "Сессии уже лежат в SQLite, так что resume - это чтение снапшота и повторная подписка клиента. План:";
const QUOTE = "Сессии уже лежат в SQLite, так что resume - это чтение снапшота и повторная подписка клиента";
const TYPED = "А снапшот пишется на каждом ходу или по таймеру?";

/** The transcript's origin in the window (screen 1: chat card at 280, under the 60 header). */
const T = { x: 280, y: 60 };
/** «Selection toolbar» at 211, 147 of the transcript, 324x30 with the microphone. */
const BAR = { x: T.x + 211, y: T.y + 147, w: 324, h: 30 };
/** «Quote reply» at 172, 214 of the transcript, 440x133. */
const REPLY = { x: T.x + 172, y: T.y + 214, w: 440, h: 133 };

/** Marks the first paragraph of the reply like a selection. */
function Selected({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    const p = [...document.querySelectorAll("p")].find((x) => x.textContent === PARAGRAPH);
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const Ctor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (!p || !registry || !Ctor) return;
    const range = document.createRange();
    range.selectNodeContents(p);
    registry.set("gremlin-quote", new Ctor(range));
    return () => void registry.delete("gremlin-quote");
  }, []);
  return <>{children}</>;
}

function Screen({ overlay }: { overlay: ReactNode }) {
  return (
    <Selected>
      <AppShell
        sidebar={<div />}
        chat={<ChatCard header={null} transcript={<TranscriptView items={screen1Items} />} composer={<div style={{ height: 101 }} />} />}
        rightPanel={<RightPanel />}
      />
      {overlay}
    </Selected>
  );
}

/** The compared area: the transcript (screens 8 and 9 have the composer of screen 14, 101 tall, so it is 731 tall). */
const TRANSCRIPT: [number, number, number, number] = [281, 61, 823, 730];
const BEADS = previewRect([294, 390, 16, 126], 2);

export const polish079Screens: StandScreen[] = [
  {
    id: "selection-8",
    title: "Выделение текста (экран 8)",
    task: "POLISH-079",
    preview: "8-selection",
    only: [TRANSCRIPT],
    ignore: [
      BEADS,
      // The microphone and the separator before it (not built).
      previewRect([BAR.x + BAR.w - 30, BAR.y, 30, BAR.h], 2),
    ],
    render: () => (
      <Screen
        overlay={
          <Patch at={[BAR.x, BAR.y, BAR.w, BAR.h]}>
            <SelectionToolbar onReply={noop} onStartChip={noop} />
          </Patch>
        }
      />
    ),
  },
  {
    id: "reply-9",
    title: "Ответ на выделение (экран 9)",
    task: "POLISH-079",
    preview: "9-quote-reply",
    only: [TRANSCRIPT],
    ignore: [
      BEADS,
      // The microphone of the field (not built).
      previewRect([REPLY.x + 343, REPLY.y + 69, 15, 15], 3),
    ],
    render: () => (
      <Screen
        overlay={
          <Patch at={[REPLY.x, REPLY.y, REPLY.w, REPLY.h]}>
            {/* From the top: without the microphone the typed text fits one line and the field is lower. */}
            <div style={{ alignSelf: "flex-start" }}>
              <QuoteReply quote={QUOTE} initialText={TYPED} onSend={noop} onClose={noop} onStartChip={noop} autoFocus={false} />
            </div>
          </Patch>
        }
      />
    ),
  },
];

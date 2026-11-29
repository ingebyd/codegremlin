// The chips table of screen 1 (CHIP-026) with the design's rows, for the stand screens 1, 15 and 16.
// The app shows the chip's recap as its progress (the daemon has no progress); the design's «41 из 58»
// and its bar are fixtures. Apart from chips.tsx so transcript.tsx can import it without a cycle.
import { ChipsTableView, type ChipRowView } from "@/features/chips/ChipsTable";
import type { TranscriptItem } from "@/features/transcript";

export const SCREEN1_CHIP_ROWS: ChipRowView[] = [
  { key: "c1", status: "running", title: "Тесты worktree-менеджера", branch: "agent/worktree-tests", progress: "41 из 58", fraction: 45 / 64, time: "2:14" },
  { key: "c2", status: "running", title: "Парсер ответа llama.app", branch: "agent/llama-parser", progress: "3 из 7", fraction: 28 / 64, time: "0:52" },
];

/** The table as a transcript item, where the stand screens had a box for it. */
export const screen1ChipsItem: TranscriptItem = { kind: "custom", key: "chips", node: <ChipsTableView rows={SCREEN1_CHIP_ROWS} /> };

/** Screen 15: the same chips wait for the model server (`queued`, gray bars). */
export const screen15ChipsItem: TranscriptItem = {
  kind: "custom",
  key: "chips",
  node: <ChipsTableView rows={SCREEN1_CHIP_ROWS.map((r) => ({ ...r, status: "queued" as const }))} />,
};

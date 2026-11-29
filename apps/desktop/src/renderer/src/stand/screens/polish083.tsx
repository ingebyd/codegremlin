// POLISH-083 stand screens (no design): the quiet line «время · т/с» under the last reply of a finished turn,
// and the same with its tooltip open and an estimated count. Not part of the visual check (no preview).
import { ChatCard } from "@/features/chat/ChatCard";
import { TranscriptView } from "@/features/transcript";
import type { TranscriptItem } from "@/features/transcript/model";
import { TurnStatsLine } from "@/features/transcript/TurnStatsLine";
import { AppShell } from "@/shell/AppShell";
import type { StandScreen } from "../types";

const STATS = { durationMs: 4230, outputTokens: 120, generationMs: 3150, firstTokenMs: 820, requests: 2, estimated: false };

const items = (tip: boolean, estimated: boolean): TranscriptItem[] => [
  { kind: "user", key: "u1", text: "Почему тесты кэша падают через раз?" },
  {
    kind: "tool",
    key: "t1",
    call: { name: "bash", subject: "bun test src/cache.test.ts", status: "done", details: [], subjectArg: { name: "command", text: "bun test src/cache.test.ts" }, output: "1 fail" },
    summary: "1 fail · 0.8 s",
  },
  { kind: "text", key: "m3-text", text: "Кэш пересобирается на каждый запрос, а должен жить между запросами. Тест ловит это, когда два запроса попадают в одну миллисекунду.", live: false },
  tip
    ? { kind: "custom", key: "m3-stats", node: <TurnStatsLine stats={{ ...STATS, estimated }} open /> }
    : { kind: "turnStats", key: "m3-stats", stats: { ...STATS, estimated } },
  { kind: "user", key: "u2", text: "Почини" },
  { kind: "text", key: "m5-text", text: "Готово: кэш живёт в модуле, тест проходит 50 раз подряд.", live: false },
  { kind: "turnStats", key: "m5-stats", stats: { durationMs: 12_400, outputTokens: 310, generationMs: 9800, firstTokenMs: 1200, requests: 4, estimated } },
];

function Screen({ tip, estimated }: { tip: boolean; estimated: boolean }) {
  return (
    <AppShell
      sidebar={<div />}
      chat={<ChatCard header={null} transcript={<TranscriptView items={items(tip, estimated)} />} composer={<div style={{ height: 101 }} />} />}
    />
  );
}

export const polish083Screens: StandScreen[] = [
  { id: "turn-stats", title: "Время ответа и т/с под ответом", task: "POLISH-083", render: () => <Screen tip={false} estimated={false} /> },
  { id: "turn-stats-tip", title: "Время ответа: подсказка, оценочный счёт", task: "POLISH-083", render: () => <Screen tip estimated /> },
];

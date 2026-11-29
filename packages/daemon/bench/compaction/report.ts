// Tables of the COMPACT-061 results: `bun bench/compaction/report.ts <results.jsonl> [--run <id>]` (`--run`
// is required once the file holds more than one run). Prints Markdown: totals per mode, per task and mode,
// each compaction, and what was lost.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { RunMetrics } from "./run.ts";

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { run: { type: "string" } } });
  const file = positionals[0];
  if (!file) throw new Error("usage: report.ts <results.jsonl> [--run <id>]");
  console.log(report(readFileSync(file, "utf8"), values.run));
}

export function report(jsonl: string, run?: string): string {
  const rows = jsonl
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunMetrics)
    .filter((m) => !run || m.run === run);
  const runs = [...new Set(rows.map((m) => m.run))];
  if (runs.length > 1) throw new Error(`${runs.length} runs: pick one with --run (${runs.join(", ")})`);
  const out: string[] = [];
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const sum = (list: RunMetrics[], f: (m: RunMetrics) => number) => list.reduce((n, m) => n + f(m), 0);
  const avg = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
  const modes = ["none", "summary", "jev"].filter((mode) => rows.some((m) => m.mode === mode));

  out.push("| Режим | Решено | Баллы задач | Сжатий | Откатов Jev | Ошибок сжатия | Было → стало, средн. | Время сжатия, средн. с | Время, мин | Запросов OpenRouter | Токенов OpenRouter (вход/выход) |");
  out.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const mode of modes) {
    const list = rows.filter((m) => m.mode === mode);
    const comps = list.flatMap((m) => m.compactions);
    const or = list.reduce((n, m) => n + (m.openRouter?.requests ?? 0), 0);
    // Counted at the request (COMPACT-062), fallbacks included; rows from before only have the accepted ones.
    const orIn = list.reduce((n, m) => n + (m.openRouter?.tokens ? m.openRouter.tokens.input : m.compactions.reduce((a, c) => a + (c.jev?.input ?? 0), 0)), 0);
    const orOut = list.reduce((n, m) => n + (m.openRouter?.tokens ? m.openRouter.tokens.output : m.compactions.reduce((a, c) => a + (c.jev?.output ?? 0), 0)), 0);
    out.push(
      `| ${mode} | ${list.filter((m) => m.solved).length}/${list.length} | ${sum(list, (m) => m.score.got)}/${sum(list, (m) => m.score.of)} | ${comps.length} | ${comps.filter((c) => c.fallback).length} | ${sum(list, (m) => m.compactionErrors.length)} | ${comps.length ? `${k(Math.round(avg(comps.map((c) => c.tokensBefore))))} → ${k(Math.round(avg(comps.map((c) => c.tokensAfter))))}` : "-"} | ${comps.length ? avg(comps.map((c) => c.seconds)).toFixed(1) : "-"} | ${(sum(list, (m) => m.seconds) / 60).toFixed(0)} | ${mode === "jev" ? or : "-"} | ${mode === "jev" ? `${k(orIn)}/${k(orOut)}` : "-"} |`,
    );
  }

  out.push("", "| Задача | Режим | Повтор | Решена | Баллы | Ходов модели | Макс. промпт | Сжатий | Время, мин | Примечание |");
  out.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const m of [...rows].sort((a, b) => a.task.localeCompare(b.task) || modes.indexOf(a.mode) - modes.indexOf(b.mode) || a.repeat - b.repeat)) {
    const note = [m.note, m.error?.slice(0, 80), m.otherModels?.length ? `параллельно: ${m.otherModels.join(", ")}` : "", m.compactionErrors.length ? `ошибки сжатия: ${m.compactionErrors.join(", ")}` : ""].filter(Boolean).join("; ").replace(/\|/g, "/");
    out.push(`| ${m.task} | ${m.mode} | ${m.repeat} | ${m.solved ? "да" : "нет"} | ${m.score.got}/${m.score.of} | ${m.calls} | ${k(m.maxPromptTokens)} | ${m.compactions.length} | ${(m.seconds / 60).toFixed(1)} | ${note} |`);
  }

  const withComps = rows.filter((m) => m.compactions.length);
  if (withComps.length) {
    out.push("", "| Задача | Режим | Повтор | № | Запуск | Способ | Было | Стало | Сжатие | Время, с | Пересказано / как есть | Jev: вызовов, убрано, обрезано, запросов, токены | Откат |");
    out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const m of withComps) {
      m.compactions.forEach((c, i) => {
        const j = c.jev ? `${c.jev.calls}, ${c.jev.callsDropped}, ${c.jev.resultsDropped}, ${c.jev.requests}, ${k(c.jev.input ?? 0)}/${k(c.jev.output ?? 0)}` : "-";
        const share = c.tokensBefore > 0 ? `${Math.round((1 - c.tokensAfter / c.tokensBefore) * 100)}%` : "-";
        out.push(`| ${m.task} | ${m.mode} | ${m.repeat} | ${i + 1} | ${c.trigger} | ${c.method} | ${k(c.tokensBefore)} | ${k(c.tokensAfter)} | ${share} | ${c.seconds} | ${c.summarized} / ${c.kept} | ${j} | ${c.fallback ?? "-"} |`);
      });
    }
  }

  const lost = rows.filter((m) => m.lost.length);
  if (lost.length) {
    out.push("", "Что потерялось (по проверке задачи):", "");
    for (const m of lost) out.push(`- ${m.task} / ${m.mode} / ${m.repeat}: ${m.lost.slice(0, 8).join("; ")}${m.lost.length > 8 ? `; ещё ${m.lost.length - 8}` : ""}`);
  }
  return out.join("\n");
}

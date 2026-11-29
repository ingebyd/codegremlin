// Markdown tables from the runner's JSON lines (CONN-041).
//
//   bun bench/conversation-format/report.ts <results.jsonl> [--run <id>]   (default: the latest run)
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { RunMetrics } from "./run.ts";

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
const round = (x: number) => Math.round(x);

/** Failures of a run: invalid JSON / unknown tool / bad arguments / empty reply / API error. */
export function failureCell(rows: RunMetrics[]): string {
  const f = (k: keyof RunMetrics["failures"]) => sum(rows.map((r) => r.failures[k]));
  return `${f("invalidJson")}/${f("unknownTool")}/${f("badArgs")}/${f("emptyResponse")}/${f("apiErrors")}`;
}

/** Reasoning: calls that streamed it / kept in history / went back out of those that could. */
export function reasoningCell(rows: RunMetrics[]): string {
  const r = (k: "serverSent" | "inHistory" | "sentBack" | "checked") => sum(rows.map((x) => x.reasoning[k]));
  return `${r("serverSent")} / ${r("inHistory")} / ${r("sentBack")} из ${r("checked")}`;
}

export function byTaskTable(rows: RunMetrics[]): string {
  const lines = [
    "| Задача | Формат | Решена | Ходы | Токены промпта | Токены вывода | Время, с | Сбои | Размышления |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  const tasks = [...new Set(rows.map((r) => r.task))];
  const formats = [...new Set(rows.map((r) => r.format))];
  for (const task of tasks) {
    for (const format of formats) {
      const rs = rows.filter((r) => r.task === task && r.format === format);
      if (rs.length === 0) continue;
      lines.push(
        `| ${task} | ${format} | ${rs.filter((r) => r.solved).length}/${rs.length} | ${rs.map((r) => r.turns).join(", ")} | ${rs.map((r) => r.promptTokens).join(", ")} | ${rs.map((r) => r.outputTokens).join(", ")} | ${rs.map((r) => r.seconds).join(", ")} | ${failureCell(rs)} | ${reasoningCell(rs)} |`,
      );
    }
  }
  return lines.join("\n");
}

export function byFormatTable(rows: RunMetrics[]): string {
  const lines = [
    "| Формат | Решено | Ходов в среднем | Токенов промпта в среднем | Токенов вывода в среднем | Время в среднем, с | Сбои | Размышления | Куда уходят размышления |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const format of [...new Set(rows.map((r) => r.format))]) {
    const rs = rows.filter((r) => r.format === format);
    const paths = [...new Set(rs.flatMap((r) => r.reasoning.sentBackAs))].map((p) => `\`${p}\``).join(", ") || "никуда";
    lines.push(
      `| ${format} | ${rs.filter((r) => r.solved).length}/${rs.length} | ${avg(rs.map((r) => r.turns)).toFixed(1)} | ${round(avg(rs.map((r) => r.promptTokens)))} | ${round(avg(rs.map((r) => r.outputTokens)))} | ${avg(rs.map((r) => r.seconds)).toFixed(1)} | ${failureCell(rs)} | ${reasoningCell(rs)} | ${paths} |`,
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { run: { type: "string" } } });
  const file = positionals[0];
  if (!file) throw new Error("usage: report.ts <results.jsonl> [--run <id>]");
  const all = (await readFile(file, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as RunMetrics);
  const run = values.run ?? all.at(-1)?.run;
  const rows = all.filter((r) => r.run === run);
  console.log(`Run ${run}: ${rows.length} rows\n`);
  console.log(byFormatTable(rows));
  console.log();
  console.log(byTaskTable(rows));
}

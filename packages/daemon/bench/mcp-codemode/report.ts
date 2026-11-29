// Tables of the MCP-053 results: `bun bench/mcp-codemode/report.ts <results.jsonl> [--run <id>]` (`--run`
// is required once the file holds more than one run).
// Prints Markdown: totals per mode and tool count, then each run.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { RunMetrics } from "./run.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { run: { type: "string" } } });
const file = positionals[0];
if (!file) throw new Error("usage: report.ts <results.jsonl> [--run <id>]");
const rows = readFileSync(file, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as RunMetrics)
  .filter((m) => !values.run || m.run === values.run);
const runs = [...new Set(rows.map((m) => m.run))];
// Runs differ in what they cover: pooling them would sum unequal samples.
if (runs.length > 1) throw new Error(`${runs.length} runs in ${file}: pick one with --run (${runs.join(", ")})`);

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const kb = (n: number) => `${(n / 1024).toFixed(1)}`;
const sum = (list: RunMetrics[], f: (m: RunMetrics) => number) => list.reduce((n, m) => n + f(m), 0);

console.log("| Режим | Инструментов | Решено | Ходы | Токены промпта | Первый промпт (средн.) | Макс. промпт | Время, с | Ошибки вызовов | В контекст от MCP, КБ | Отдали серверы, КБ |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
const groups = new Map<string, RunMetrics[]>();
for (const m of rows) {
  const key = `${m.mode}\u0000${m.tools}`;
  groups.set(key, [...(groups.get(key) ?? []), m]);
}
for (const [key, list] of [...groups].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))) {
  const [mode, tools] = key.split("\u0000");
  console.log(
    `| ${mode} | ${tools} | ${list.filter((m) => m.solved).length}/${list.length} | ${sum(list, (m) => m.turns)} | ${k(sum(list, (m) => m.promptTokens))} | ${k(Math.round(sum(list, (m) => m.firstPromptTokens) / list.length))} | ${k(Math.max(...list.map((m) => m.maxPromptTokens)))} | ${Math.round(sum(list, (m) => m.seconds))} | ${sum(list, (m) => m.callErrors)} (+${sum(list, (m) => m.innerErrors)} в скриптах) | ${kb(sum(list, (m) => m.mcpResultBytes))} | ${kb(sum(list, (m) => m.serverBytes))} |`,
  );
}

console.log("\n| Задача | Режим | Инстр. | Решена | Ходы | Токены промпта | Макс. промпт | Время, с | Ошибки | script (упало) | Вызовов MCP | В контекст, КБ | Примечание |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const m of [...rows].sort((a, b) => a.task.localeCompare(b.task) || a.tools - b.tools || a.mode.localeCompare(b.mode) || a.repeat - b.repeat)) {
  const note = [m.note, m.error].filter(Boolean).join("; ").replace(/\|/g, "/").slice(0, 80);
  console.log(
    `| ${m.task} | ${m.mode} | ${m.tools} | ${m.solved ? "да" : "нет"} | ${m.turns} | ${k(m.promptTokens)} | ${k(m.maxPromptTokens)} | ${m.seconds} | ${m.callErrors}+${m.innerErrors} | ${m.mode === "code" ? `${m.scriptCalls} (${m.scriptFailures})` : "-"} | ${m.serverCalls} | ${kb(m.mcpResultBytes)} | ${note} |`,
  );
}

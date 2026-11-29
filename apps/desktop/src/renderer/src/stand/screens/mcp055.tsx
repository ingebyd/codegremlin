// MCP-055 screen (no preview: built from the transcript's parts): what the daemon now sends for the
// transcript. A direct call of a server named with `_` whose result has an image (open, with one image held
// back), and a script whose call is open to what it gave the script (cut by the daemon).
import type { NestedCallState } from "@code-gremlin/client";
import { ChatCard } from "@/features/chat/ChatCard";
import { TranscriptView, type TranscriptItem } from "@/features/transcript";
import { ScriptBlock } from "@/features/transcript/ScriptBlock";
import { ToolCallRow } from "@/features/transcript/ToolCallRow";
import { nestedCallView, toolCallView } from "@/features/transcript/model";
import { AppShell } from "@/shell/AppShell";
import type { StandScreen } from "../types";

/** A 320x160 bar chart (PNG). */
const CHART = "iVBORw0KGgoAAAANSUhEUgAAAUAAAACgCAIAAADywSLLAAAC4ElEQVR42u3VwQkAIQxFQeu0CGvybGF2IF6tImDCwCvg42bYds6VlLTmCSSAJQEsCWAJYEkASwJYEsASwJIAlgSwBLAkgCUBLAlgCWBJAEsCWBLAEsD6oj52UN4WYAEsgAWwAAYYYIAFsAAWwAJYAAMsgAEGWAALYAEsgAEGGGABLIAFsAAWwAIYYIABFsACWAALYIABBlgAAwywAFZ+wA4LYAHssLyzAAbYOwPssAAWwA7LOwtgeWeAHRbA3hlghwWwAHZY3lkAA+ydAXZYAHtegB0WwALYYXlnAQywdwbYYQEsgB2WdxbAAHtngB0WwN4ZYIcFsAB2WN5ZAAPsnau/M8AOyzsD7LAclncG2GF5Z+8MsMPyzgA7LIfleQF2WAB7Z4Adlnf2zgA7LO8MsMNyWN4ZYIflnb0zwA7LOwPssByWdwbYYTks7wyww/LO3hlgh+WdAXZYDksAOyzv7J0Bdlje2TsD7LC8M8AVD8tmgAGGwWaAAYYBYIABthlggGGwGWCAYbAZYIBtBhhggG0GGGAYbAYYYBgABhhgmwEGGAabAQYYBpsBBhgGgAEG2GaAAYbBZoABhgFggAG2GWCAHZbNAAMMg80AAwwDwAADbDPAAMNgM7cAw2AzwADDADDAANsMMMAw2AwwwDAADDDANgMMsMOyGWCAYbDZZoB9JJttBthmmwH2kWy2GWAfyWabAXZYNtsMsM02A+wj2WwzwD6SzTYDbLPNAPtINtsMsI9ks80A+0g22wywzTYD7CPZbDPAPpLNNgNss802A2yzzQD7SDbbDLCPZLPNANtsM8A+ks02A+wj2WwzwA7LZpsBttlmgH0km20G2Eey2WaAbbYZYB/JZpsB9pFsthlgH8lmmwG22WaAfSSbbQbYR7LZZoAdls02A2yzzQD7SDbbDLCPZLPNANtsM8A+ks025wM855KUtMA/sKToAJYAlgSwJIAlgCUBLAlgSQBLtXqSPduR/c+50wAAAABJRU5ErkJggg==";

function Chat({ items }: { items: TranscriptItem[] }) {
  return <AppShell sidebar={<div />} chat={<ChatCard header={null} transcript={<TranscriptView items={items} />} composer={<div style={{ height: 101 }} />} />} />;
}

const upload = toolCallView({
  name: "mcp__storage___upload",
  args: { path: "reports/weekly.png" },
  status: "done",
  result: "Uploaded reports/weekly.png (2 renditions)",
  mcp: { server: "storage_", tool: "upload" },
  images: [
    { mimeType: "image/png", data: CHART, bytes: 790 },
    { mimeType: "image/png", bytes: 3_400_000 },
  ],
});

const CODE = `const page = await mcp.wiki.get_page({ id: "resume" });
const owners = await mcp.storage_.owners({ path: "reports" });
return { title: page.title, owners: owners.length };`;

const CALLS: NestedCallState[] = [
  {
    id: "p.1",
    name: "mcp__wiki__get_page",
    args: '{"id":"resume"}',
    status: "done",
    mcp: { server: "wiki", tool: "get_page" },
    result: '{\n  "title": "Resume после снапшота",\n  "updated": "2026-11-20",\n  "body": "Клиент запрашивает хвост событий с последнего seq…',
    resultBytes: 18_400,
  },
  { id: "p.2", name: "mcp__storage___owners", args: '{"path":"reports"}', status: "done", mcp: { server: "storage_", tool: "owners" }, result: '["vlad","ci-bot"]' },
];

const script = toolCallView({ name: "script", args: { code: CODE }, status: "done", result: '{\n  "title": "Resume после снапшота",\n  "owners": 2\n}' });

export const mcpDataScreen: StandScreen = {
  id: "mcp-data",
  title: "MCP: картинка в результате, сервер с подчёркиванием, результат вызова из скрипта",
  task: "MCP-055",
  render: () => (
    <Chat
      items={[
        { kind: "user", key: "u0", text: "Загрузи недельный отчёт и скажи, кто владельцы папки" },
        { kind: "custom", key: "upload", node: <ToolCallRow call={upload} defaultExpanded /> },
        { kind: "custom", key: "script", node: <ScriptBlock call={script} code={CODE} calls={CALLS.map(nestedCallView)} openCalls={["p.1", "p.2"]} /> },
        { kind: "text", key: "a0", text: "Отчёт загружен, у папки два владельца.", live: false },
      ]}
    />
  ),
};

export const mcp055Screens: StandScreen[] = [mcpDataScreen];

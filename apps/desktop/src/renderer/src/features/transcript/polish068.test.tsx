// POLISH-068: a turn the daemon stopped because the model made the same tool call again and again
// (`tool_loop`). The block says which tool and how many times, in ru and en; a direct MCP call by its server
// and its own name, `script` as a script; the code stays on the right. The sidebar uses the same text.
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, UserError } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "./Transcript";
import { turnErrorText } from "./TurnError";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

const stopped = (error: UserError): ChatMessage[] => [
  { role: "user", text: "find the issues", timestamp: 1 },
  { role: "assistant", text: "", thinking: "", toolCalls: [], error, timestamp: 2 },
];

async function mount(messages: ChatMessage[], lng = ru) {
  const d = new FakeDaemon({ sessions: [session()], messages: { s1: messages } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const loop = (params: Record<string, string | number>): UserError => ({ code: "tool_loop", params });

describe("the stop for repeats in the transcript", () => {
  test("ru: the tool and the count, the code on the right", async () => {
    await mount(stopped(loop({ tool: "mcp_search", count: 5 })));
    const block = screen.getByRole("alert");
    expect(block.textContent).toContain("Ход остановлен: модель 5 раз подряд вызвала «mcp_search» с теми же данными");
    expect(block.textContent).toContain("tool_loop");
    expect(block.textContent).not.toContain("Ход остановлен из-за ошибки");
  });

  test("en: the same in English", async () => {
    await mount(stopped(loop({ tool: "read", count: 5 })), en);
    expect(screen.getByRole("alert").textContent).toContain("Turn stopped: the model called “read” 5 times in a row with the same input");
  });

  test("replies cut by the length limit: no word about the same input", async () => {
    const error = loop({ tool: "write", count: 5, reason: "length" });
    await mount(stopped(error));
    expect(screen.getByRole("alert").textContent).toContain("5 ответов подряд не поместились в лимит длины");
    expect(turnErrorText(en.t, error)).toBe("Turn stopped: 5 replies in a row hit the length limit in the middle of a tool call");
    expect(turnErrorText(en.t, loop({ tool: "", count: 5, reason: "length" }))).toContain("5 replies in a row");
  });

  test("a direct MCP call by its server and its own name, not mcp__server__tool", async () => {
    const error = loop({ tool: "mcp__github__list_issues", count: 5, server: "github", mcpTool: "list_issues" });
    await mount(stopped(error));
    const text = screen.getByRole("alert").textContent!;
    expect(text).toContain("Ход остановлен: модель 5 раз подряд вызвала «list_issues» из MCP-сервера «github» с теми же данными");
    expect(text).not.toContain("mcp__github__list_issues");
    cleanup();
    await mount(stopped(error), en);
    expect(screen.getByRole("alert").textContent).toContain(
      "Turn stopped: the model called “list_issues” of the MCP server “github” 5 times in a row with the same input",
    );
  });

  test("a script as a script", async () => {
    await mount(stopped(loop({ tool: "script", count: 5 })));
    expect(screen.getByRole("alert").textContent).toContain("Ход остановлен: модель 5 раз подряд запустила один и тот же скрипт");
    cleanup();
    await mount(stopped(loop({ tool: "script", count: 5 })), en);
    expect(screen.getByRole("alert").textContent).toContain("Turn stopped: the model ran the same script 5 times in a row");
  });
});

describe("turnErrorText for tool_loop", () => {
  test("Russian plural forms of the count", () => {
    const t = ru.t.bind(ru);
    expect(turnErrorText(t, loop({ tool: "bash", count: 1 }))).toBe("Ход остановлен: модель 1 раз подряд вызвала «bash» с теми же данными");
    expect(turnErrorText(t, loop({ tool: "bash", count: 3 }))).toBe("Ход остановлен: модель 3 раза подряд вызвала «bash» с теми же данными");
    expect(turnErrorText(t, loop({ tool: "bash", count: 5 }))).toBe("Ход остановлен: модель 5 раз подряд вызвала «bash» с теми же данными");
    expect(turnErrorText(t, loop({ tool: "bash", count: 22 }))).toBe("Ход остановлен: модель 22 раза подряд вызвала «bash» с теми же данными");
  });

  test("without the tool or the count (an older daemon): the generic text", () => {
    expect(turnErrorText(ru.t.bind(ru), { code: "tool_loop" })).toBe("Ход остановлен из-за ошибки");
    expect(turnErrorText(en.t.bind(en), { code: "tool_loop", params: { tool: "bash" } })).toBe("The turn stopped because of an error");
  });
});

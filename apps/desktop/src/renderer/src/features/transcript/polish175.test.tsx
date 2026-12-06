// POLISH-175: while the model writes a tool call, the chat shows «Пишет diagram.html… 4,2 КБ» (or «Готовит вызов
// design_write…» before the call names its file) with a spinner where the call's card will be. The row grows with the
// daemon's updates, gives way to the card when the reply's message comes, and goes with a stop.
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "./Transcript";

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode, lng = createI18n("ru")) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;
const prompt: ChatMessage = { role: "user", text: "draw it", timestamp: 1 };

async function mount(over: Partial<SessionMeta> = {}, lng?: ReturnType<typeof createI18n>) {
  const d = new FakeDaemon({ sessions: [session({ status: "running", ...over })], messages: { s1: [prompt] } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const row = () => document.querySelector<HTMLElement>("[data-tool-progress]");
const caret = () => document.querySelector("[class*='caret']");

test("the row appears in place of the caret, grows, and gives way to the call's card", async () => {
  const d = await mount();
  await d.push({ t: "streamStart", id: "s1" });
  expect(caret()).not.toBeNull();
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "write", bytes: 0 });
  expect(row()!.textContent).toBe("Готовит вызов write…");
  expect(row()!.querySelector("svg")).not.toBeNull();
  expect(caret()).toBeNull();
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "write", bytes: 4300, path: "/work/repo/docs/diagram.html" });
  expect(row()!.textContent).toBe("Пишет diagram.html…4,2 КБ");
  expect(row()!.title).toBe("/work/repo/docs/diagram.html");
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "write", bytes: 3 * 1024 * 1024 + 200_000, path: "/work/repo/docs/diagram.html" });
  expect(row()!.textContent).toBe("Пишет diagram.html…3,2 МБ");
  // The call is whole: the row stays without its spinner (codex round 2); the reply's message brings the card.
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "write", bytes: 3_400_000, path: "/work/repo/docs/diagram.html", done: true });
  expect(row()!.textContent).toBe("Пишет diagram.html…3,2 МБ");
  expect(row()!.querySelector("svg")).toBeNull();
  await d.push({
    t: "message",
    id: "s1",
    message: { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "write", args: { path: "docs/notes.md", content: "hi" } }], timestamp: 2 },
  });
  expect(row()).toBeNull();
  expect(document.body.textContent).toContain("notes.md");
});

test("the reply's message replaces the row even without the end; a stop takes it away", async () => {
  const d = await mount();
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "write", bytes: 900, path: "a.txt" });
  expect(row()!.textContent).toBe("Пишет a.txt…900 Б");
  await d.push({
    t: "message",
    id: "s1",
    message: { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "write", args: { path: "a.txt", content: "x" } }], timestamp: 2 },
  });
  expect(row()).toBeNull();

  // The next reply is stopped while it writes its call.
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "design_write", bytes: 2048, path: "page.html" });
  expect(row()!.textContent).toBe("Пишет page.html…2 КБ");
  await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 3, error: { code: "aborted" } } });
  expect(row()).toBeNull();
  expect(caret()).toBeNull();
});

test("text before the call stays, the row follows it; en", async () => {
  const d = await mount({}, createI18n("en"));
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "delta", id: "s1", kind: "text", delta: "Drawing the diagram now." });
  await d.push({ t: "toolCallProgress", id: "s1", index: 1, name: "design_write", bytes: 0 });
  expect(row()!.textContent).toBe("Preparing the design_write call…");
  await d.push({ t: "toolCallProgress", id: "s1", index: 1, name: "design_write", bytes: 4300, path: "diagram.html" });
  expect(row()!.textContent).toBe("Writing diagram.html…4.2 KB");
  const text = document.body.textContent ?? "";
  expect(text.indexOf("Drawing the diagram now.")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("Drawing the diagram now.")).toBeLessThan(text.indexOf("Writing diagram.html"));
  expect(caret()).toBeNull();
});

test("no tool named yet: a generic line", async () => {
  const d = await mount();
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "", bytes: 12 });
  expect(row()!.textContent).toBe("Готовит вызов инструмента…12 Б");
});

test("codex round 1: a reading tool is prepared, not written; a chapter call has no row; two calls two rows", async () => {
  const d = await mount();
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "read", bytes: 40, path: "src/a.ts" });
  expect(row()!.textContent).toBe("Готовит вызов read…40 Б");
  await d.push({ t: "toolCallProgress", id: "s1", index: 0, name: "read", bytes: 40, path: "src/a.ts", done: true });
  await d.push({ t: "toolCallProgress", id: "s1", index: 1, name: "chapter", bytes: 10 });
  // The whole read keeps its row while the reply goes on; the chapter call has none.
  expect(document.querySelectorAll("[data-tool-progress]")).toHaveLength(1);
  await d.push({ t: "toolCallProgress", id: "s1", index: 2, name: "write", bytes: 2048, path: "a.html" });
  await d.push({ t: "toolCallProgress", id: "s1", index: 3, name: "edit", bytes: 100, path: "b.ts" });
  await d.push({ t: "toolCallProgress", id: "s1", index: 2, name: "write", bytes: 4096, path: "a.html" });
  const rows = [...document.querySelectorAll<HTMLElement>("[data-tool-progress]")].map((r) => r.textContent);
  expect(rows).toEqual(["Готовит вызов read…40 Б", "Пишет a.html…4 КБ", "Пишет b.ts…100 Б"]);
});

test("codex round 1: reasoning before the call is a finished step, the row is the one live sign", async () => {
  const d = await mount();
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "delta", id: "s1", kind: "thinking", delta: "Plan the page." });
  await d.push({ t: "toolCallProgress", id: "s1", index: 1, name: "design_write", bytes: 300, path: "page.html" });
  expect(row()).not.toBeNull();
  expect(document.querySelector("[data-live]")).toBeNull();
});

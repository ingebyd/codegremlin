// MCP-055: what the daemon now sends for the transcript: images of a result, the server and tool of an MCP
// call (never parsed from the name), and what a script's call gave the script, shown when the call opens.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, NestedCallState } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { NestedCallRow } from "./ScriptBlock";
import { Transcript } from "./Transcript";
import { nestedCallView, toolCallView } from "./model";
import { resetStepGroups } from "./StepGroup";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  // The rows themselves: every step group (POLISH-087) starts open.
  resetStepGroups(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function mount(messages: ChatMessage[], lng = ru) {
  const d = new FakeDaemon({ sessions: [session()], messages: { s1: messages } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

describe("an MCP call", () => {
  test("a server named with `_`: the tag and the tool come from the daemon, not from the name", async () => {
    await mount([
      { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "mcp__storage___upload", args: { file: "a.png" }, mcp: { server: "storage_", tool: "upload" } }], timestamp: 1 },
      { role: "toolResult", toolCallId: "c1", toolName: "mcp__storage___upload", text: "uploaded", isError: false, timestamp: 2, mcp: { server: "storage_", tool: "upload" } },
    ]);
    const row = screen.getByLabelText("MCP storage_: upload").closest("button")!;
    const name = screen.getByLabelText("MCP storage_: upload");
    expect([...name.children].map((c) => c.textContent)).toEqual(["storage_", "upload"]);
    expect(row.textContent).toContain('{"file":"a.png"}');
  });

  test("without the daemon's server and tool (an older transcript) the name shows as it is", () => {
    const view = toolCallView({ name: "mcp__a__b", args: { x: 1 }, status: "done" });
    expect(view.mcp).toBeUndefined();
    expect(view.subjectArg).toEqual({ name: "args", text: '{"x":1}' });
  });

  test("images of the result: counted on the row, drawn when it opens; one held back is named with its size", async () => {
    await mount([
      { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "mcp__shots__take", args: {}, mcp: { server: "shots", tool: "take" } }], timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "mcp__shots__take",
        text: "two shots",
        isError: false,
        timestamp: 2,
        images: [
          { mimeType: "image/png", data: PNG, bytes: 70 },
          { mimeType: "image/png", bytes: 3 * 1024 * 1024 },
        ],
      },
    ]);
    const row = screen.getByLabelText("MCP shots: take").closest("button")!;
    expect(row.textContent).toContain("2 картинки");
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.click(row);
    const img = screen.getByRole("img", { name: "Картинка 1 из результата take" }) as HTMLImageElement;
    expect(img.src).toBe(`data:image/png;base64,${PNG}`);
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.getByText("картинка image/png, 3 МБ: не показана")).toBeTruthy();
    expect(screen.getByText("two shots")).toBeTruthy();
  });

  test("a result with only an image (no text) still opens", async () => {
    await mount(
      [
        { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "mcp__shots__take", args: {}, mcp: { server: "shots", tool: "take" } }], timestamp: 1 },
        { role: "toolResult", toolCallId: "c1", toolName: "mcp__shots__take", text: "", isError: false, timestamp: 2, images: [{ mimeType: "image/gif", data: "R0lGODlhAQABAAAAACw=", bytes: 14 }] },
      ],
      en,
    );
    const row = screen.getByLabelText("MCP shots: take").closest("button")!;
    expect(row.textContent).toContain("1 image");
    fireEvent.click(row);
    expect(screen.getByRole("img", { name: "Image 1 of the result of take" })).toBeTruthy();
  });
});

describe("a script's call", () => {
  const call = (over: Partial<NestedCallState>): NestedCallState => ({ id: "p.1", name: "mcp__storage___upload", args: '{"f":"a"}', status: "done", mcp: { server: "storage_", tool: "upload" }, ...over });

  test("opens to its arguments and what it gave the script, as it is (a big number stays exact)", () => {
    render(wrap(<NestedCallRow call={nestedCallView(call({ result: '{"id":9007199254740993,"ok":true}' }))} />));
    const head = screen.getByRole("button");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(head);
    const item = screen.getByRole("listitem");
    expect(within(item).getByText("результат")).toBeTruthy();
    expect(within(item).getByText('{"id":9007199254740993,"ok":true}')).toBeTruthy();
    expect(within(item).getByLabelText("MCP storage_: upload")).toBeTruthy();
  });

  test("a cut result says how large it was; one not kept says so", () => {
    render(wrap(<NestedCallRow call={nestedCallView(call({ result: "head of it", resultBytes: 10_000 }))} />));
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("head of it")).toBeTruthy();
    expect(screen.getByText("показано начало, всего 10 КБ")).toBeTruthy();
    cleanup();
    render(wrap(<NestedCallRow call={nestedCallView(call({ id: "p.2", resultBytes: 3 * 1024 * 1024 }))} />, en));
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("result not kept (3 MB)")).toBeTruthy();
  });

  test("a call with nothing more to show does not open", () => {
    render(wrap(<NestedCallRow call={nestedCallView({ id: "p.3", name: "probe", args: "short", status: "running" })} />));
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBeNull();
  });
});

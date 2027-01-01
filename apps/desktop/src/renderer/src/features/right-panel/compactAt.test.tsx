// The handle of the auto-compaction threshold on the «Контекст» bar: it shows while it moves, saves once let go.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { CommandError, type ContextUsage } from "@code-gremlin/client";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "@/i18n";
import { ContextBlock, type ContextBlockProps } from "./ContextBlock";

afterEach(cleanup);
const i18n = createI18n("ru");
const context: ContextUsage = {
  window: 100_000,
  tokens: 20_000,
  threshold: 60,
  autoCompactAt: 60_000,
  categories: { messages: 20_000, toolOutput: 0, tools: 0, mcpTools: 0, systemPrompt: 0, buffer: 40_000, free: 40_000 },
};
const view = (props: Partial<ContextBlockProps> = {}) => (
  <I18nextProvider i18n={i18n}>
    <ContextBlock context={context} {...props} />
  </I18nextProvider>
);
const slider = () => screen.getByRole<HTMLInputElement>("slider");
const shown = (n: number) => expect(screen.queryByText((text) => text.replace(/\s/g, " ") === `Автосжатие при ${n} %`)).not.toBeNull();

test("dragging shows the new threshold, letting go saves it once", async () => {
  let done = () => {};
  const save = vi.fn(() => new Promise<void>((r) => (done = r)));
  const { rerender } = render(view({ onCompactAt: save }));
  expect([slider().min, slider().max, slider().value]).toEqual(["50", "90", "60"]);
  fireEvent.change(slider(), { target: { value: "75" } });
  fireEvent.change(slider(), { target: { value: "80" } });
  expect(save).not.toHaveBeenCalled();
  shown(80);
  fireEvent.pointerUp(slider());
  expect(save.mock.calls).toEqual([[80]]);
  rerender(view({ onCompactAt: save, context: { ...context, threshold: 80, autoCompactAt: 80_000 } }));
  await act(async () => done());
  shown(80);
  fireEvent.blur(slider());
  expect(save).toHaveBeenCalledTimes(1);
});

test("moved back before the answer: the last choice is sent too; a blur sends nothing twice", async () => {
  const done: (() => void)[] = [];
  const save = vi.fn((_: number) => new Promise<void>((r) => void done.push(r)));
  render(view({ onCompactAt: save }));
  fireEvent.change(slider(), { target: { value: "80" } });
  fireEvent.pointerUp(slider());
  fireEvent.blur(slider());
  expect(save.mock.calls).toEqual([[80]]);
  fireEvent.change(slider(), { target: { value: "60" } });
  fireEvent.pointerUp(slider());
  expect(save.mock.calls).toEqual([[80], [60]]);
  await act(async () => done[0]!());
  expect(slider().value).toBe("60");
  await act(async () => done[1]!());
  expect(slider().value).toBe("60");
});

test("an answer while the handle moves on does not take it back", async () => {
  let done = () => {};
  render(view({ onCompactAt: () => new Promise<void>((r) => (done = r)) }));
  fireEvent.change(slider(), { target: { value: "80" } });
  fireEvent.pointerUp(slider());
  fireEvent.change(slider(), { target: { value: "70" } });
  await act(async () => done());
  expect(slider().value).toBe("70");
});

test("a level held down by the reply's room stays there when the threshold goes up", () => {
  render(view({ onCompactAt: async () => {}, context: { ...context, tokens: 70_000, threshold: 80, autoCompactAt: 75_000 } }));
  fireEvent.change(slider(), { target: { value: "90" } });
  expect(screen.getByText(/До автосжатия/).textContent!.replace(/\s/g, " ")).toBe("До автосжатия 5 тыс.");
});

test("a refused change: the handle goes back, a line says so", async () => {
  render(view({ onCompactAt: () => Promise.reject(new CommandError("setCompactAt", { code: "not_connected" })) }));
  fireEvent.change(slider(), { target: { value: "90" } });
  await act(async () => void fireEvent.pointerUp(slider()));
  expect(slider().value).toBe("60");
  expect(screen.getByRole("alert").textContent).toBe("Порог не сохранился");
});

test("a threshold of the settings out of the handle's range shows as it is; no handle for an older daemon", () => {
  const { rerender } = render(view({ onCompactAt: async () => {}, context: { ...context, threshold: 30 } }));
  shown(30);
  expect(slider().value).toBe("50");
  rerender(view());
  expect(screen.queryByRole("slider")).toBeNull();
});

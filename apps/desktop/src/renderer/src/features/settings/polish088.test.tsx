// POLISH-088: the repeat penalty row of «Профили моделей»: on a local Chat model only, empty by default (the
// server decides), a number goes out as `repeatPenalty`, «Сбросить» clears it; a daemon before it shows none.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ModelProfile, ModelProfileDefaults } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { ProfilesView, type ProfileConnection } from "./profiles/ProfilesView";

afterEach(cleanup);

const DEFAULTS: ModelProfileDefaults = {
  contextWindow: 40960,
  maxTokens: 8192,
  temperature: null,
  repeatPenalty: null,
  compat: {},
  reasoning: false,
  editMode: "edit",
  format: "chat",
  formats: ["chat", "responses"],
  cacheRetention: "none",
};

const LOCAL: ProfileConnection = { id: "lms", name: "LM Studio", kind: "local", models: ["lfm3-omni-2b"] };
const CLOUD: ProfileConnection = { id: "or", name: "OpenRouter", kind: "cloud", models: ["lfm3-omni-2b"] };

function mount(o: { connection?: ProfileConnection; profile?: ModelProfile; defaults?: ModelProfileDefaults } = {}) {
  const onChange = vi.fn();
  const c = o.connection ?? LOCAL;
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <ProfilesView
        connections={[c]}
        target={{ connectionId: c.id, modelId: "lfm3-omni-2b" }}
        onTarget={() => {}}
        profile={o.profile ?? {}}
        defaults={o.defaults ?? DEFAULTS}
        onChange={onChange}
        onResetAll={() => {}}
      />
    </I18nextProvider>,
  );
  return onChange;
}

describe("repeat penalty row", () => {
  test("a local Chat model: the row, empty by default, a number goes out", () => {
    const onChange = mount();
    const input = screen.getByLabelText("Штраф за повторы") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("решает сервер");
    expect(hintOf(input)).toMatch(/от 1 до 2, только локальному серверу в формате Chat/);
    fireEvent.change(input, { target: { value: "1,1" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({ repeatPenalty: 1.1 });
  });

  test("a set value shows with «Сбросить», which clears it", () => {
    const onChange = mount({ profile: { repeatPenalty: 1.15 } });
    expect((screen.getByLabelText("Штраф за повторы") as HTMLInputElement).value).toBe("1.15");
    const resets = screen.getAllByText("Сбросить");
    fireEvent.click(resets[resets.length - 1]!);
    expect(onChange).toHaveBeenCalledWith({ repeatPenalty: null });
  });

  test("no row on a cloud connection, in another format, or from a daemon before it", () => {
    mount({ connection: CLOUD });
    expect(screen.queryByLabelText("Штраф за повторы")).toBeNull();
    cleanup();
    mount({ profile: { format: "responses" } });
    expect(screen.queryByLabelText("Штраф за повторы")).toBeNull();
    cleanup();
    const { repeatPenalty: _, ...older } = DEFAULTS;
    mount({ defaults: older });
    expect(screen.queryByLabelText("Штраф за повторы")).toBeNull();
  });
});

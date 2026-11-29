// POLISH-117: a settings field's hint is no longer printed under it. A muted «i» after the field opens it
// in a tooltip on hover and on keyboard focus; a refused value stays visible under the field.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ClientError, ModelProfileDefaults } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { hintIconOf, rowOf } from "./hint.test-util";
import { ProfilesView, type ProfileConnection } from "./profiles/ProfilesView";
import { SettingsBlock, SettingsLink, SettingsRow } from "./SettingsRows";

afterEach(cleanup);

const DEFAULTS: ModelProfileDefaults = {
  contextWindow: 262144,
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
const HINT = /^по умолчанию решает сервер · от 0 до 2$/;

function mount(lang: "ru" | "en" = "ru", fieldErrors?: Record<string, ClientError>) {
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <ProfilesView
        connections={[LOCAL]}
        target={{ connectionId: LOCAL.id, modelId: "lfm3-omni-2b" }}
        onTarget={() => {}}
        profile={{}}
        defaults={DEFAULTS}
        fieldErrors={fieldErrors}
        onChange={vi.fn()}
        onResetAll={() => {}}
      />
    </I18nextProvider>,
  );
}

const temperature = () => screen.getByLabelText("Температура") as HTMLInputElement;

describe("hint icon of a settings row", () => {
  test("no hint under the field, an «i» after it instead", () => {
    mount();
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByText(/по умолчанию 262\s144/)).toBeNull();
    const icon = hintIconOf(temperature())!;
    expect(icon).toBeTruthy();
    expect(icon.getAttribute("aria-label")).toBe("Подсказка");
    expect(icon.tagName).toBe("BUTTON");
    expect(screen.queryByRole("tooltip")).toBeNull();
    // Every field of the form with a hint has its icon; the English name too.
    expect(within(rowOf(screen.getByLabelText("Размер контекста"))).getAllByRole("button", { name: "Подсказка" })).toHaveLength(1);
    cleanup();
    mount("en");
    expect(hintIconOf(screen.getByLabelText("Temperature"))!.getAttribute("aria-label")).toBe("Hint");
  });

  test("hover opens the tooltip with the same text, leaving closes it", () => {
    mount();
    const icon = hintIconOf(temperature())!;
    fireEvent.mouseEnter(icon);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toMatch(HINT);
    expect(icon.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(icon.getAttribute("aria-describedby")!)?.textContent).toMatch(HINT);
    fireEvent.mouseLeave(icon);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(icon.getAttribute("aria-describedby")).toBeNull();
  });

  test("keyboard focus opens it, blur and esc close it", () => {
    mount();
    const icon = hintIconOf(temperature())!;
    fireEvent.focus(icon);
    expect(screen.getByRole("tooltip").textContent).toMatch(HINT);
    fireEvent.keyDown(icon, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.blur(icon);
    fireEvent.focus(icon);
    expect(screen.getByRole("tooltip").textContent).toMatch(HINT);
    fireEvent.blur(icon);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  test("a refused value stays visible under the field; the hint is still in the tooltip", () => {
    mount("ru", { temperature: { code: "profile_invalid", params: { field: "temperature" } } });
    const row = rowOf(temperature());
    const alert = within(row).getByRole("alert");
    expect(alert.textContent).toBeTruthy();
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(hintIconOf(temperature())!);
    expect(screen.getByRole("tooltip").textContent).toMatch(HINT);
    expect(screen.getByRole("tooltip").contains(alert)).toBe(false);
  });

  test("the generic row: the icon goes after the field, a row without a hint has none", () => {
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <SettingsBlock>
          <SettingsRow label="С подсказкой" labelFor="a" hint="текст подсказки" error={<span role="alert">ошибка</span>}>
            <input id="a" />
            <SettingsLink quiet>Сбросить</SettingsLink>
          </SettingsRow>
          <SettingsRow label="Без подсказки" labelFor="b">
            <input id="b" />
          </SettingsRow>
          <SettingsRow label="Пустая подсказка" labelFor="c" hint="">
            <input id="c" />
          </SettingsRow>
        </SettingsBlock>
      </I18nextProvider>,
    );
    expect(screen.queryByText("текст подсказки")).toBeNull();
    expect(screen.getByText("ошибка")).toBeTruthy();
    const icon = hintIconOf(screen.getByLabelText("С подсказкой"))!;
    // In the DOM after the field and the row's text action; CSS order puts it before «Сбросить».
    expect(icon.parentElement!.previousElementSibling?.textContent).toBe("Сбросить");
    expect(hintIconOf(screen.getByLabelText("Без подсказки"))).toBeNull();
    expect(hintIconOf(screen.getByLabelText("Пустая подсказка"))).toBeNull();
    fireEvent.mouseEnter(icon);
    expect(screen.getByRole("tooltip").textContent).toBe("текст подсказки");
  });
});

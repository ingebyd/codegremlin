import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test } from "vitest";
import { createI18n } from "@/i18n";
import { MainWindow } from "./MainWindow";

afterEach(cleanup);

test.each([
  ["ru", "Новая сессия", "Настройки"],
  ["en", "New session", "Settings"],
] as const)("the shell speaks %s", (lng, newSession, settings) => {
  render(
    <I18nextProvider i18n={createI18n(lng)}>
      <MainWindow />
    </I18nextProvider>,
  );
  expect(screen.getByRole("button", { name: new RegExp(newSession) })).toBeTruthy();
  expect(screen.getByRole("button", { name: new RegExp(settings) })).toBeTruthy();
  // Native traffic lights in the app: the slot is there, the drawn circles are not.
  expect(document.querySelectorAll(".lights")).toHaveLength(1);
  expect(document.querySelectorAll(".light")).toHaveLength(0);
});

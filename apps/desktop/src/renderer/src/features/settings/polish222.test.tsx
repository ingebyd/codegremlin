// POLISH-222: a chat's «Всегда» rule for file changes covers files anywhere on the disk (a chat has no worktree), and
// the settings say so; a project's stays «Правки файлов в worktree».
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test } from "vitest";
import type { PermissionRulesState } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { AutoRulesView } from "./autoRules/AutoRulesView";

afterEach(cleanup);

const RULES: PermissionRulesState = {
  defaultMode: "auto",
  auto: { allow: [], deny: [] },
  projects: [
    { project: "/Users/me/dev/app", rules: [{ id: "p1", kind: "edit", createdAt: 0 }] },
    { project: "chat:c1", rules: [{ id: "c1", kind: "edit", createdAt: 0 }] },
  ],
};

test("a chat's edit rule names its real reach; a project's names the worktree", () => {
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <AutoRulesView rules={RULES} tilde={(p) => p} onAdd={() => {}} onRemove={() => {}} onRemoveProjectRule={() => {}} onOpenDefaults={() => {}} />
    </I18nextProvider>,
  );
  expect(screen.getByText("Правки файлов в worktree")).toBeTruthy();
  expect(screen.getByText("Правки файлов по всему диску, кроме защищённых мест")).toBeTruthy();
});

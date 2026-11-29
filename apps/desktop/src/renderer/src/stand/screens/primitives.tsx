// Primitives placed where design.pen has them on screens of later tasks, each over the fill the
// design has behind it. Only the primitive rectangles are compared.
import type { ReactNode } from "react";
import { Archive, FolderOpen, GitBranch, PanelLeft, Pencil, Search, Square, Trash2 } from "lucide-react";
import { BranchPill, Button, Dialog, IconButton, Menu, StatusSign, TextField, Toggle, Tooltip } from "@/ui";
import { Patch, previewRect } from "../Patch";
import type { Rect, StandScreen } from "../types";
import f from "./fixtures.module.css";

interface Placed {
  at: Rect;
  backdrop?: string;
  className?: string;
  node: ReactNode;
}

function Backdrop({ children }: { children: ReactNode }) {
  return <div style={{ position: "absolute", inset: 0, background: "var(--bg)" }}>{children}</div>;
}

function placedScreen(id: string, preview: string, title: string, items: Placed[], extra?: { ignore?: Rect[]; overlay?: ReactNode }): StandScreen {
  return {
    id,
    title,
    task: "GUI-009",
    preview,
      only: items.map((i) => previewRect(i.at)),
    ignore: extra?.ignore,
    render: () => (
      <Backdrop>
        {items.map((i, n) => (
          <Patch key={n} at={i.at} backdrop={i.backdrop} backdropClass={i.className}>
            {i.node}
          </Patch>
        ))}
        {extra?.overlay}
      </Backdrop>
    ),
  };
}

const noop = () => {};

/** Screen 1: status marks in the session tree (the waiting one sits on the active row). */
const screen1 = placedScreen("prim-1", "1-expanded", "Знаки статуса (экран 1)", [
  { at: [20, 145.5, 16, 16], backdrop: "var(--row-active-bg)", node: <StatusSign status="waiting" /> },
  { at: [42, 196.5, 16, 16], node: <StatusSign status="running" /> },
  { at: [42, 298.5, 16, 16], node: <StatusSign status="done" /> },
  { at: [42, 349.5, 16, 16], node: <StatusSign status="queued" /> },
  { at: [20, 550.5, 16, 16], node: <StatusSign status="error" /> },
]);

/** Screen 2: branch pill in the header, inline permission buttons. */
const screen2 = placedScreen("prim-2", "2-collapsed", "Плашка ветки, кнопки запроса (экран 2)", [
  { at: [386, 23, 186, 22], backdrop: "var(--card)", node: <BranchPill branch="agent/daemon-protocol" /> },
  {
    at: [656, 739, 79, 26],
    className: f.permissionBackdrop,
    node: (
      <Button variant="ghost" size="compact">
        Запретить
      </Button>
    ),
  },
  {
    at: [815, 739, 95, 26],
    className: f.permissionBackdrop,
    node: (
      <Button variant="soft" size="compact" hint="↵">
        Разрешить
      </Button>
    ),
  },
]);

/** Screen 3: tooltip «Закрепить сайдбар ⌘B» and the pressed «sidebar» icon button. */
const screen3 = placedScreen("prim-3", "3-hover", "Подсказка и иконка-кнопка (экран 3)", [
  { at: [98, 20, 28, 28], node: <IconButton icon={PanelLeft} label="sidebar" active /> },
  { at: [290, 21, 165, 28], backdrop: "var(--card)", node: <Tooltip shortcut="⌘B">Закрепить сайдбар</Tooltip> },
]);

/** Screen 4: switch (off) and the main button «Начать». */
const screen4 = placedScreen("prim-4", "4-new-session", "Переключатель и основная кнопка (экран 4)", [
  { at: [682, 515, 28, 16], backdrop: "var(--card)", node: <Toggle checked={false} onChange={noop} label="branch" /> },
  {
    at: [1116, 672, 70, 30],
    backdrop: "var(--raised)",
    node: (
      <Button variant="primary">
        Начать
      </Button>
    ),
  },
]);

/** Screen 10: session row menu with «Переименовать» highlighted and «Остановить» disabled. */
const screen10 = placedScreen("prim-10", "10-session-menu", "Меню (экран 10)", [
  {
    at: [238, 476, 236, 189],
    node: (
      <Menu
        width={236}
        initialHighlight="rename"
        onSelect={noop}
        items={[
          { id: "rename", label: "Переименовать", icon: Pencil, shortcut: "↵" },
          { id: "finder", label: "Показать в Finder", icon: FolderOpen },
          { id: "branch", label: "Копировать ветку", icon: GitBranch },
          { id: "stop", label: "Остановить", icon: Square, disabled: true },
          { kind: "separator", id: "sep" },
          { id: "archive", label: "Архивировать", icon: Archive, shortcut: "⌘E" },
          { id: "delete", label: "Удалить…", icon: Trash2, shortcut: "⌘⌫", danger: true },
        ]}
      />
    ),
  },
]);

/** Screen 11: inline text field of a row being renamed, text selected. */
function RenameField() {
  return (
    <TextField
      variant="inline"
      defaultValue="Профили моделей"
      label="rename"
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      style={{ width: 216 }}
    />
  );
}
const screen11 = placedScreen(
  "prim-11",
  "11-rename",
  "Поле ввода в строке (экран 11)",
  [{ at: [44, 400, 216, 24], backdrop: "var(--raised)", node: <RenameField /> }],
  // The selected text and the caret: an offscreen capture has no focused window, so the browser
  // draws neither. Only the field itself is compared.
  { ignore: [[49, 403, 125, 19]] },
);

/** Screen 13: search field of the archive page. */
const screen13 = placedScreen("prim-13", "13-archive", "Поле поиска (экран 13)", [
  {
    at: [1152, 47, 240, 30],
    backdrop: "var(--card)",
    node: <TextField icon={Search} placeholder="Найти в архиве" label="search" style={{ width: 240 }} />,
  },
]);

/** Screen 15: inverted button «Повторить» in the error block. */
const screen15 = placedScreen("prim-15", "15-model-down", "Инверсная кнопка (экран 15)", [
  {
    at: [510, 731, 86, 28],
    className: f.errorBackdrop,
    node: (
      <Button variant="inverse" size="sm">
        Повторить
      </Button>
    ),
  },
]);

/** Screen 12: delete dialog over the scrim; the checkbox block and the «В архив» link are GUI-012. */
const screen12: StandScreen = {
  id: "prim-12",
  title: "Диалог, обычная и красная кнопки (экран 12)",
  task: "GUI-009",
  preview: "12-delete",
  only: [previewRect([480, 250, 480, 296])],
  ignore: [previewRect([500, 364, 440, 112]), previewRect([500, 502, 69, 19])],
  render: () => (
    <Backdrop>
      <Dialog
        onClose={noop}
        title="Удалить сессию «Демон: протокол сессий»?"
        description="Транскрипт и 4 чипа удалятся без возможности вернуть. Если сессия ещё может пригодиться, отправьте её в архив"
        secondaryAction={<span style={{ width: 69, height: 19 }} />}
        actions={
          <>
            <Button>Отмена</Button>
            <Button variant="danger">Удалить</Button>
          </>
        }
      >
        <div className={f.dialogOptions} />
      </Dialog>
    </Backdrop>
  ),
};

export const primitiveScreens: StandScreen[] = [screen1, screen2, screen3, screen4, screen10, screen11, screen12, screen13, screen15];

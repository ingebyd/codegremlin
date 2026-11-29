// Every primitive in every state the design has, for people looking at the stand. Not compared.
import { useState, type ReactNode } from "react";
import { Archive, FolderOpen, GitBranch, PanelLeft, Pencil, Plus, Search, Square, Trash2 } from "lucide-react";
import { BranchPill, Button, IconButton, Keycap, Menu, SESSION_STATUSES, StatusSign, TextField, Toggle, Tooltip } from "@/ui";
import type { StandScreen } from "../types";
import s from "./gallery.module.css";

function Group({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className={s.group}>
      <span className={s.caption}>{caption}</span>
      {children}
    </div>
  );
}

function Sheet() {
  const [on, setOn] = useState(false);
  return (
    <div className={s.sheet}>
      <Group caption="Button md 30 · primary / secondary / ghost / soft / danger / inverse">
        <div className={s.row}>
          <Button variant="primary">Начать</Button>
          <Button>Отмена</Button>
          <Button variant="ghost">Отменить всё</Button>
          <Button variant="soft">Выбрать модель</Button>
          <Button variant="danger">Удалить</Button>
          <Button variant="inverse">Повторить</Button>
        </div>
      </Group>
      <Group caption="Button sm 28 · xs 26 · compact 26">
        <div className={s.row}>
          <Button variant="primary" size="sm">
            Коммит
          </Button>
          <Button size="sm">Не сейчас</Button>
          <Button size="xs">Сжать сессию</Button>
          <Button variant="ghost" size="compact">
            Запретить
          </Button>
          <Button variant="soft" size="compact" hint="↵">
            Разрешить
          </Button>
          <Button size="sm" icon={Plus}>
            С иконкой
          </Button>
        </div>
      </Group>
      <Group caption="IconButton 28 / 22 / 20 · active">
        <div className={s.surface}>
          <IconButton icon={PanelLeft} label="sidebar" />
          <IconButton icon={PanelLeft} label="sidebar" active />
          <IconButton icon={Search} label="search" size={22} />
          <IconButton icon={Pencil} label="more" size={20} strong />
        </div>
      </Group>
      <Group caption="Keycap · compact">
        <div className={s.row}>
          <Keycap>⌘N</Keycap>
          <Keycap>⌘,</Keycap>
          <Keycap compact>⌘B</Keycap>
        </div>
      </Group>
      <Group caption="StatusSign · queued running waiting done error stopped">
        <div className={s.surface}>
          {SESSION_STATUSES.map((st) => (
            <StatusSign key={st} status={st} label={st} />
          ))}
        </div>
      </Group>
      <Group caption="BranchPill">
        <div className={s.row}>
          <BranchPill branch="agent/daemon-protocol" />
        </div>
      </Group>
      <Group caption="Tooltip">
        <div className={s.row}>
          <Tooltip shortcut="⌘B">Закрепить сайдбар</Tooltip>
        </div>
      </Group>
      <Group caption="Toggle">
        <div className={s.row}>
          <Toggle checked={on} onChange={setOn} label="toggle" />
        </div>
      </Group>
      <Group caption="TextField search · inline">
        <TextField icon={Search} placeholder="Найти в архиве" label="search" />
        <TextField variant="inline" defaultValue="Профили моделей" label="rename" />
      </Group>
      <Group caption="НЕТ В МАКЕТЕ (решение 2026-11-20) · hover / focus / disabled">
        <div className={s.row}>
          <Button variant="primary" data-force-state="hover">
            Начать
          </Button>
          <Button data-force-state="hover">Отмена</Button>
          <Button variant="ghost" data-force-state="hover">
            Отменить всё
          </Button>
          <Button variant="danger" data-force-state="hover">
            Удалить
          </Button>
        </div>
        <div className={s.row}>
          <Button variant="primary" data-force-state="focus">
            Начать
          </Button>
          <Button data-force-state="focus">Отмена</Button>
          <IconButton icon={PanelLeft} label="sidebar" data-force-state="focus" />
          <Toggle checked={false} onChange={() => {}} label="focus" data-force-state="focus" />
        </div>
        <div className={s.row}>
          <Button variant="primary" disabled>
            Начать
          </Button>
          <Button disabled>Отмена</Button>
          <IconButton icon={PanelLeft} label="sidebar" disabled />
          <Toggle checked={false} onChange={() => {}} label="disabled" disabled />
        </div>
      </Group>
      <Group caption="НЕТ В МАКЕТЕ (решение 2026-11-20) · Toggle on">
        <div className={s.row}>
          <Toggle checked onChange={() => {}} label="on" />
          <Toggle checked={false} onChange={() => {}} label="off" />
        </div>
      </Group>
      <Group caption="Menu · highlighted / disabled / danger">
        <Menu
          width={236}
          initialHighlight="rename"
          onSelect={() => {}}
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
      </Group>
    </div>
  );
}

export const gallerySheet: StandScreen = {
  id: "primitives",
  title: "Все примитивы и состояния",
  task: "GUI-009",
  render: () => <Sheet />,
};

// Screen 20 «Первый запуск» without column content: window, card, traffic lights, sidebar with
// «Новая сессия» and «Настройки», chat header. The tree, transcript, composer and model menu belong
// to GUI-012 and GUI-014 and are left out of the check.
import { useTranslation } from "react-i18next";
import { ChatCard, ChatTitle } from "@/features/chat/ChatCard";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { AppShell } from "@/shell/AppShell";
import type { StandScreen } from "../types";

function FirstLaunchShell() {
  const { t } = useTranslation();
  return <AppShell sidebar={<Sidebar />} chat={<ChatCard header={<ChatTitle>{t("chat.newSessionTitle")}</ChatTitle>} />} />;
}

export const shellScreen: StandScreen = {
  id: "shell-20",
  title: "Каркас окна: экран 20 без содержимого колонок",
  task: "GUI-009",
  preview: "20-first-launch",
  ignore: [
    // Sidebar tree: «Проектов пока нет» (GUI-012).
    [12, 104, 257, 732],
    // Chat body under the header: empty state, composer, model menu (GUI-014).
    [281, 61, 1151, 831],
  ],
  render: () => <FirstLaunchShell />,
};

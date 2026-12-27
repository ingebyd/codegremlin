// Strings of CHIP-027: the new session fields of M3 (DESIGN-SPEC 11.1: «Модель для чипов», «Работать в
// текущей ветке»), the git errors of `create` with their actions. The macOS notifications
// moved to main (CHIP-029, `src/shared/sessionNotify.ts`). Spread
// into ru.ts and en.ts.

export const chip027Ru = {
  newSessionM3: {
    subtitle: "Агент работает в своём worktree и своей ветке, ваша рабочая копия не меняется (без коммитов git - прямо в папке)",
    chipModel: "Модель для чипов",
    chipModelDefault: "как у сессии",
    branch: "Ветка",
    inPlace: "Работать в текущей ветке",
    inPlaceOff: "Выключено: новый worktree от текущей ветки, ветка agent/<slug> появится с первой правкой файлов; без коммитов git - прямо в папке",
    inPlaceOn: "Включено: агент работает прямо в папке, в текущей ветке",
    notGitRepo: "Папка не git-репозиторий, агенту негде создать свой worktree",
    noCommits: "В репозитории ещё нет коммитов, агенту не от чего создать свой worktree",
    gitInit: "git init",
    workInFolder: "Работать в папке",
    gitInitFailed: "Не удалось создать git-репозиторий ({{code}})",
    gitInitDialog: {
      title: "Создать git-репозиторий в «{{folder}}»?",
      body: "Будет создан git-репозиторий и первый коммит «Initial commit» со всеми файлами папки, кроме перечисленных в .gitignore. Потом сессия начнётся в своём worktree",
      cancel: "Отмена",
      confirm: "Создать и начать",
    },
  },
};

export const chip027En: typeof chip027Ru = {
  newSessionM3: {
    subtitle: "The agent works in its own worktree and branch, your working copy stays as it is (without git commits, right in the folder)",
    chipModel: "Model for chips",
    chipModelDefault: "same as session",
    branch: "Branch",
    inPlace: "Work in the current branch",
    inPlaceOff: "Off: a new worktree from the current branch, its branch agent/<slug> comes with the first file change; without git commits, right in the folder",
    inPlaceOn: "On: the agent works right in the folder, on the current branch",
    notGitRepo: "The folder is not a git repository, so the agent has nowhere to make its worktree",
    noCommits: "The repository has no commits yet, so the agent has nothing to branch its worktree from",
    gitInit: "git init",
    workInFolder: "Work in the folder",
    gitInitFailed: "Could not create the git repository ({{code}})",
    gitInitDialog: {
      title: "Create a git repository in “{{folder}}”?",
      body: "This creates a git repository and a first commit “Initial commit” with all the folder's files, except those listed in .gitignore. Then the session starts in its own worktree",
      cancel: "Cancel",
      confirm: "Create and start",
    },
  },
};

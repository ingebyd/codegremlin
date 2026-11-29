// POLISH-081: collapsible projects in the sidebar and recaps without markdown. The folder icon of a
// project row (and of «Без папки») hides and shows its sessions; the state goes to the prefs and comes
// back on the next launch; a collapsed project shows its session count and a status dot while one of
// them runs or waits; the open session of a collapsed project stays in view; the recap line has no
// markdown marks.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { AppRoot } from "@/app/AppRoot";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { ConnectedTree } from "@/features/sidebar/connected";
import { plainText } from "@/features/sidebar/plainText";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { SCRATCH_GROUP } from "@/features/sidebar/tree";
import { createI18n } from "@/i18n";
import type { AgentApi, UiPrefs } from "../../../shared/api";

const GREMLIN = "/Users/me/dev/Code-Gremlin";
const CRM = "/Users/me/dev/FDL-crm";
const SCRATCH = "/Users/me/.code-gremlin/scratch/x1";

let saved: UiPrefs[];
let remembered: UiPrefs;

beforeEach(() => {
  saved = [];
  remembered = {};
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => remembered, save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: async () => null,
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useSidebarStore.setState({ projectOrder: [], collapsedProjects: [] });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

const SESSIONS: SessionMeta[] = [
  session({ id: "g1", title: "Демон: протокол", repoRoot: GREMLIN, cwd: GREMLIN, createdAt: 1 }),
  session({ id: "g2", title: "Сайдбар", repoRoot: GREMLIN, cwd: GREMLIN, createdAt: 2 }),
  session({ id: "g2c", parentId: "g2", title: "Чип сайдбара", repoRoot: GREMLIN, cwd: GREMLIN, createdAt: 3, status: "running" }),
  session({ id: "c1", title: "посмотри проект", repoRoot: CRM, cwd: CRM, createdAt: 4, recap: "Проект это **AutoService SaaS** (a `Next.js` app)" }),
  session({ id: "x1", title: "Привет", repoRoot: SCRATCH, cwd: SCRATCH, scratch: true, createdAt: 5, status: "waiting" }),
];

async function mount(language: "ru" | "en" = "ru", sessions = SESSIONS) {
  const d = new FakeDaemon({ sessions });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <DaemonProvider client={d.client}>
        <ConnectedTree />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  return d;
}

const group = (name: string) => screen.getByRole("group", { name });
const toggle = (name: string) => within(group(name)).getByRole("button", { name: new RegExp(`^(Свернуть|Развернуть|Collapse|Expand) ${name}`) });
const titles = (name: string) => [...group(name).querySelectorAll("[data-row-title]")].map((x) => x.textContent);

describe("collapse and expand", () => {
  test("the folder icon hides the project's sessions and shows them again", async () => {
    await mount();
    expect(titles("Code-Gremlin")).toEqual(["Демон: протокол", "Сайдбар", "Чип сайдбара"]);
    const button = toggle("Code-Gremlin");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("title")).toBe("Свернуть");
    fireEvent.click(button);
    expect(titles("Code-Gremlin")).toEqual([]);
    expect(toggle("Code-Gremlin").getAttribute("aria-expanded")).toBe("false");
    expect(toggle("Code-Gremlin").getAttribute("title")).toBe("Развернуть");
    // Other projects stay as they were.
    expect(titles("FDL-crm")).toEqual(["посмотри проект"]);
    fireEvent.click(toggle("Code-Gremlin"));
    expect(titles("Code-Gremlin")).toEqual(["Демон: протокол", "Сайдбар", "Чип сайдбара"]);
  });

  test("POLISH-113: no «Без папки» group to collapse (its sessions are chats)", async () => {
    await mount();
    expect(screen.queryByRole("group", { name: "Без папки" })).toBeNull();
    expect(screen.queryByText("Привет")).toBeNull();
  });

  test("the toggle is a button: keyboard focus and Enter work, a press on it starts no drag", async () => {
    await mount();
    const button = toggle("FDL-crm");
    expect(button.tagName).toBe("BUTTON");
    button.focus();
    expect(document.activeElement).toBe(button);
    // A native button turns Enter and Space into a click; jsdom does not, so the click is what is checked.
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.click(button);
    expect(titles("FDL-crm")).toEqual([]);
    expect(document.activeElement).toBe(toggle("FDL-crm"));
    // A press on it and a pointer moving away start no drag: the order stays, nothing is saved.
    const row = group("FDL-crm").querySelector<HTMLElement>("[data-project-row]")!;
    fireEvent.pointerDown(toggle("FDL-crm"), { button: 0, pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(row, { pointerId: 1, clientY: 100 });
    expect(row.closest("[data-dragging]")).toBeNull();
    fireEvent.pointerUp(row, { pointerId: 1, clientY: 100 });
    expect(useSidebarStore.getState().projectOrder).toEqual([]);
    // The same press on the row itself does start one (the check above is not vacuous).
    fireEvent.pointerDown(row, { button: 0, pointerId: 2, clientY: 0 });
    fireEvent.pointerMove(row, { pointerId: 2, clientY: 100 });
    expect(row.closest("[data-dragging]")).not.toBeNull();
    fireEvent.pointerCancel(row, { pointerId: 2 });
  });

  test("English tips and names", async () => {
    await mount("en");
    const button = toggle("Code-Gremlin");
    expect(button.getAttribute("title")).toBe("Collapse");
    fireEvent.click(button);
    expect(toggle("Code-Gremlin").getAttribute("title")).toBe("Expand");
    expect(toggle("Code-Gremlin").getAttribute("aria-label")).toBe("Expand Code-Gremlin, 3 sessions, some running");
  });
});

describe("saved and restored", () => {
  test("a collapse goes to the prefs; expanding takes it out", async () => {
    await mount();
    fireEvent.click(toggle("Code-Gremlin"));
    fireEvent.click(toggle("FDL-crm"));
    expect(saved.at(-1)).toEqual({ collapsedProjects: [GREMLIN, CRM] });
    fireEvent.click(toggle("Code-Gremlin"));
    expect(saved.at(-1)).toEqual({ collapsedProjects: [CRM] });
  });

  test("the remembered list comes back at launch and the tree starts collapsed", async () => {
    remembered = { collapsedProjects: [CRM] };
    render(<AppRoot />);
    await waitFor(() => expect(useSidebarStore.getState().collapsedProjects).toEqual([CRM]));
    cleanup();
    await mount();
    expect(titles("FDL-crm")).toEqual([]);
    expect(toggle("FDL-crm").getAttribute("aria-expanded")).toBe("false");
    expect(titles("Code-Gremlin")).toHaveLength(3);
  });
});

describe("collapsed summary", () => {
  test("the session count, and the dot of the most urgent running or waiting session", async () => {
    await mount();
    // Expanded: no count, no dot.
    expect(group("Code-Gremlin").querySelector("[data-project-count]")).toBeNull();
    fireEvent.click(toggle("Code-Gremlin"));
    fireEvent.click(toggle("FDL-crm"));
    const row = (name: string) => group(name).querySelector("[data-project-row]")!;
    // Chips count: three sessions, one of them a running chip.
    expect(row("Code-Gremlin").querySelector("[data-project-count]")!.textContent).toBe("3");
    expect(row("Code-Gremlin").querySelector("[data-status]")!.getAttribute("data-status")).toBe("running");
    expect(toggle("Code-Gremlin").getAttribute("aria-label")).toBe("Развернуть Code-Gremlin, 3 сессии, есть идущие");
    // Nothing runs: the count alone.
    expect(row("FDL-crm").querySelector("[data-project-count]")!.textContent).toBe("1");
    expect(row("FDL-crm").querySelector("[data-status]")).toBeNull();
    expect(toggle("FDL-crm").getAttribute("aria-label")).toBe("Развернуть FDL-crm, 1 сессия");
  });

  test("waiting wins over running", async () => {
    await mount("ru", [
      session({ id: "a", repoRoot: GREMLIN, cwd: GREMLIN, status: "running", createdAt: 1 }),
      session({ id: "b", repoRoot: GREMLIN, cwd: GREMLIN, status: "waiting", createdAt: 2 }),
      session({ id: "c", repoRoot: GREMLIN, cwd: GREMLIN, status: "error", createdAt: 3 }),
    ]);
    fireEvent.click(toggle("Code-Gremlin"));
    expect(group("Code-Gremlin").querySelector("[data-project-row] [data-status]")!.getAttribute("data-status")).toBe("waiting");
  });
});

describe("the open session of a collapsed project", () => {
  test("a root session stays in view under the header, alone", async () => {
    await mount();
    act(() => openSession("g1"));
    fireEvent.click(toggle("Code-Gremlin"));
    expect(titles("Code-Gremlin")).toEqual(["Демон: протокол"]);
    // Opening another session of another project hides it again.
    act(() => openSession("c1"));
    expect(titles("Code-Gremlin")).toEqual([]);
  });

  test("an open chip stays with its parent, other chips and sessions hide", async () => {
    await mount();
    act(() => openSession("g2c"));
    fireEvent.click(toggle("Code-Gremlin"));
    expect(titles("Code-Gremlin")).toEqual(["Сайдбар", "Чип сайдбара"]);
  });
});

describe("recap without markdown", () => {
  test("the row's second line shows the words, not the marks", async () => {
    await mount();
    const row = group("FDL-crm").querySelector("[data-session-id='c1']")!;
    expect(row.textContent).toContain("Проект это AutoService SaaS (a Next.js app)");
    expect(row.textContent).not.toMatch(/[*`]/);
  });

  test.each([
    ["**bold** and __bold__", "bold and bold"],
    ["*it* and _it_, snake_case_name stays", "it and it, snake_case_name stays"],
    ["`code` with `**not bold**`", "code with **not bold**"],
    ["# Heading\n\nText", "Heading Text"],
    ["## Итог ##\nissue #12", "Итог issue #12"],
    ["[docs](https://x.dev/a) and ![img](a.png) <https://x.dev>", "docs and img https://x.dev"],
    ["- one\n- two\n* three\n1. four\n2) five", "one two three four five"],
    ["- [x] done\n- [ ] todo", "done todo"],
    ["> quoted\n> line", "quoted line"],
    ["~~old~~ new", "old new"],
    ["Changed api__v2__handler and __init__.py", "Changed api__v2__handler and init.py"],
    ["__bold__, snake__case", "bold, snake__case"],
    ["```ts\nconst a = 1;\n```", "const a = 1;"],
    ["Fixed:\n```py\nif x**2 > y**2:\n    # comment\n    - 1\n```\nafter *it*", "Fixed: if x**2 > y**2: # comment - 1 after it"],
    ["```\nunclosed **x**", "unclosed **x**"],
    ["2 * 3 * 4 = 24", "2 * 3 * 4 = 24"],
    ["\\*not italic\\*", "*not italic*"],
    ["***both***", "both"],
    ["---\nafter", "after"],
    ["Готово: 3 файла, ветка feat/x", "Готово: 3 файла, ветка feat/x"],
  ])("%j -> %j", (md, text) => {
    expect(plainText(md)).toBe(text);
  });
});

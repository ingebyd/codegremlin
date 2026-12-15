import { afterEach, describe, expect, test } from "vitest";
import { shortPath as chipPath } from "./features/chips/ChipTab";
import { commonDir } from "./features/chips/ConnectedDeleteDialog";
import { groupProjects, moveProject, splitPath } from "./features/sidebar/tree";
import { shortPath, shortPathsIn } from "./features/transcript/steps";
import { below, folderKey, lastPart, trimFolder, withTilde } from "./paths";

const onWindows = () => void (window.agent = { platform: "windows" } as typeof window.agent);
afterEach(() => void delete window.agent);

const DIR = "C:\\Users\\me\\Мой проект";
const HOME = "C:\\Users\\me";

test("parts of a path by system", () => {
  expect(lastPart("C:\\a\\b.html", true)).toBe("b.html");
  expect(lastPart("a/b.html", true)).toBe("b.html");
  expect(lastPart("C:\\", true)).toBe("C:\\");
  expect(lastPart("/a/b\\c", false)).toBe("b\\c");
  expect(trimFolder("C:\\", true)).toBe("C:\\");
  expect(trimFolder("C:\\a\\", true)).toBe("C:\\a");
  expect(trimFolder("/", false)).toBe("/");
  expect(folderKey("c:/A/b/", true)).toBe(folderKey("C:\\a\\B", true));
  expect(folderKey("/A", false)).not.toBe(folderKey("/a", false));
  expect(below("c:/users/me/x", HOME, true)).toBe("/x");
  expect(below("C:\\Users\\meow", HOME, true)).toBeNull();
  expect(withTilde("/Users/me/x", "/Users/me", false)).toBe("~/x");
});

describe("on Windows", () => {
  test("the transcript shortens paths of the session's folder and the home", () => {
    onWindows();
    expect(shortPath(`${DIR}\\src\\a.ts`, DIR, HOME)).toBe("src\\a.ts");
    expect(shortPath("c:/users/me/мой проект/src/a.ts", DIR, HOME)).toBe("src/a.ts");
    expect(shortPath(DIR, DIR, HOME)).toBe(".");
    expect(shortPath(`${DIR} 2\\a.ts`, DIR, HOME)).toBe("~\\Мой проект 2\\a.ts");
    expect(shortPath("D:\\x", DIR, HOME)).toBe("D:\\x");
    expect(shortPathsIn("type C:\\Users\\me\\p\\a.ts && dir c:/users/me/p", "C:\\Users\\me\\p", HOME)).toBe("type a.ts && dir .");
  });

  test("one project whatever the case and the slashes, named after its folder", () => {
    onWindows();
    const s = (id: string, repoRoot: string, createdAt: number) => ({ id, parentId: null, repoRoot, createdAt }) as Parameters<typeof groupProjects>[0][number];
    const groups = groupProjects([s("1", DIR, 1), s("2", "c:/users/ME/мой проект/", 2), s("3", "D:\\", 3)], HOME, ["D:\\", DIR.toLowerCase()]);
    expect(groups.map((g) => [g.root, g.name, g.location, g.sessions.length])).toEqual([["D:\\", "D:\\", "", 1], [DIR, "Мой проект", "~", 2]]);
    expect(moveProject([DIR, "D:\\"], [DIR.toLowerCase(), "E:\\x"], "D:\\", 0)).toEqual(["D:\\", DIR, "E:\\x"]);
    expect(splitPath("C:\\a")).toEqual({ parent: "C:\\", name: "a" });
  });

  test("worktree folders", () => {
    onWindows();
    expect(chipPath("C:\\w\\repo\\id")).toBe("…\\repo\\id");
    expect(commonDir(["C:\\w\\r\\p", "C:\\w\\r\\c1"])).toBe("C:\\w\\r");
  });
});

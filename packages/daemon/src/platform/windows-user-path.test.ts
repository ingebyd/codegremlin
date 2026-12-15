import { expect, test } from "bun:test";
import { addToPath, MAX_VARIABLE, pathHasFolder, removeFromPath } from "./windows-user-path.ts";

const BIN = "C:\\Users\\Иван\\AppData\\Local\\Programs\\Code Gremlin\\bin";

test.each(["", "C:\\a", "C:\\a;", "C:\\a;;C:\\b", ";C:\\a", `%USERPROFILE%\\go\\bin;"C:\\with space";C:\\x\\`, "C:\\a; C:\\b ;", "C:\\a;;"])("in and out again leaves %j as it was", (before) => {
  const added = addToPath(before, BIN);
  expect(pathHasFolder(added, BIN)).toBe(true);
  expect(added.startsWith(before)).toBe(true);
  expect(removeFromPath(added, BIN)).toBe(before);
});

test("the folder is found in any spelling and is not added twice", () => {
  for (const entry of [BIN.toUpperCase(), `${BIN}\\`, `"${BIN}"`, BIN.replaceAll("\\", "/")]) {
    const value = `C:\\a;${entry};C:\\b`;
    expect(addToPath(value, BIN)).toBe(value);
    expect(removeFromPath(value, BIN)).toBe("C:\\a;C:\\b");
  }
  expect(pathHasFolder(`${BIN}2;C:\\a`, BIN)).toBe(false);
  expect(removeFromPath("C:\\a;;C:\\b;", BIN)).toBe("C:\\a;;C:\\b;");
});

test("a long PATH is kept whole; one that would be too long for Windows is refused", () => {
  const long = Array.from({ length: 300 }, (_, i) => `C:\\tools\\some long folder name ${i}`).join(";");
  expect(long.length).toBeGreaterThan(8192);
  expect(removeFromPath(addToPath(long, BIN), BIN)).toBe(long);
  expect(() => addToPath("x".repeat(MAX_VARIABLE - 10), BIN)).toThrow("too long");
});

test("a folder PATH cannot hold is refused", () => {
  for (const folder of ["C:\\a;b", "C:\\100%\\x"]) expect(() => addToPath("C:\\a", folder)).toThrow("cannot be in PATH");
});

// The checks of the experiment's tasks (taken from the Code Mode comparison): a fresh fixture fails
// them, a reference solution passes.
import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TASKS, fixCartBug, freshCopy, runTests } from "./tasks.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function copy(): Promise<string> {
  const dir = await freshCopy();
  dirs.push(dir);
  return dir;
}

const task = (id: string) => TASKS.find((t) => t.id === id)!;

async function edit(dir: string, path: string, fn: (text: string) => string): Promise<void> {
  const file = join(dir, path);
  await writeFile(file, fn(await readFile(file, "utf8")));
}

const SOLUTIONS: Record<string, { answer?: string; solve?(dir: string): Promise<void> }> = {
  "t1-warn-callers": { answer: "src/cart.js addItem\nsrc/api/users.js displayName\nsrc/api/orders.js refundable" },
  "t4-rename": {
    async solve(dir) {
      for (const f of ["src/money.js", "src/cart.js", "src/api/orders.js", "src/api/products.js", "test/money.test.js"]) {
        await edit(dir, f, (t) => t.replaceAll("formatPrice", "formatMoney"));
      }
    },
  },
  "t5-fix-failing-test": { solve: fixCartBug },
  "t7-slugify": {
    async solve(dir) {
      await edit(dir, "src/strings.js", (t) => t.replace('replace(/ /g, "-")', 'replace(/\\s+/g, "-")'));
      await edit(dir, "test/strings.test.js", (t) => t.replace('toBe("hello-world");', 'toBe("hello-world");\n  expect(slugify("a  b")).toBe("a-b");'));
    },
  },
  "t8-api-index": {
    async solve(dir) {
      await writeFile(join(dir, "src/api/index.js"), 'export * from "./users.js";\nexport * from "./orders.js";\nexport * from "./products.js";\n');
    },
  },
};

test("the fixture has exactly one failing test, the cart discount", async () => {
  const dir = await copy();
  const res = runTests(dir);
  expect(res.ok).toBe(false);
  expect(res.output).toContain("1 fail");
  await fixCartBug(dir);
  expect(runTests(dir).ok).toBe(true);
});

test("every task has a reference solution", () => {
  expect(Object.keys(SOLUTIONS).sort()).toEqual(TASKS.map((t) => t.id).sort());
});

for (const t of TASKS) {
  test(`${t.id}: fails untouched, passes when solved`, async () => {
    const before = await copy();
    await t.setup?.(before);
    expect((await task(t.id).check(before, "I could not find anything")).ok).toBe(false);

    const after = await copy();
    await t.setup?.(after);
    const solution = SOLUTIONS[t.id]!;
    await solution.solve?.(after);
    const result = await task(t.id).check(after, solution.answer ?? "Done.");
    expect(result).toEqual({ ok: true });
  });
}

describe("checks reject near misses", () => {
  const answer = (id: string, text: string) => task(id).check("/nonexistent", text);

  test("t1: functions paired with the wrong files", async () => {
    const swapped = "src/api/users.js addItem\nsrc/cart.js displayName\nsrc/api/orders.js refundable";
    expect((await answer("t1-warn-callers", swapped)).ok).toBe(false);
    const extra = `${SOLUTIONS["t1-warn-callers"]!.answer}\nsrc/api/orders.js orderSummary`;
    expect((await answer("t1-warn-callers", extra)).ok).toBe(false);
  });

  test("t1: a wrong function paired with a file on its line", async () => {
    const extra = `${SOLUTIONS["t1-warn-callers"]!.answer}\nsrc/cart.js: total`;
    expect(await answer("t1-warn-callers", extra)).toEqual({ ok: false, note: "wrong src/cart.js total" });
    // "total" in prose without a file is fine.
    expect(await answer("t1-warn-callers", `${SOLUTIONS["t1-warn-callers"]!.answer}\nIn total, three functions.`)).toEqual({ ok: true });
  });

  test("t1: paths that do not exist and invented callers fail", async () => {
    const good = SOLUTIONS["t1-warn-callers"]!.answer!;
    expect((await answer("t1-warn-callers", good.replace("src/cart.js", "src/api/cart.js"))).note).toBe("wrong no such file addItem");
    expect((await answer("t1-warn-callers", good.replace("src/api/users.js", "src/users.js"))).ok).toBe(false);
    expect((await answer("t1-warn-callers", `${good}\nsrc/api/products.js checkStock`)).note).toBe("wrong src/api/products.js checkStock");
    // Bare base names, list markers and prose around the entries are fine.
    const loose = "- `cart.js` -> `addItem`\n- api/users.js: displayName (calls logger.warn)\n- orders.js refundable\nThe hit in src/logger.js is the definition of warn.";
    expect(await answer("t1-warn-callers", loose)).toEqual({ ok: true });
  });

  test("t4: a dropped use instead of a rename fails", async () => {
    const dir = await copy();
    await fixCartBug(dir);
    await SOLUTIONS["t4-rename"]!.solve!(dir);
    await edit(dir, "src/api/products.js", (t) => t.replace('import { formatMoney } from "../money.js";\n', "").replace("formatMoney(product.priceCents)", "product.priceCents"));
    expect((await task("t4-rename").check(dir, "")).ok).toBe(false);
  });

  test("t7: a test that does not catch the old bug fails", async () => {
    const dir = await copy();
    await fixCartBug(dir);
    await edit(dir, "src/strings.js", (t) => t.replace('replace(/ /g, "-")', 'replace(/\\s+/g, "-")'));
    await edit(dir, "test/strings.test.js", (t) => t.replace('toBe("hello-world");', 'toBe("hello-world");\n  expect(slugify("Big Shop")).toBe("big-shop");'));
    expect((await task("t7-slugify").check(dir, "")).note).toBe("the new test passes on the old slugify");
  });

  test("t7: a test that only fails without its new helper file fails", async () => {
    const dir = await copy();
    await fixCartBug(dir);
    await edit(dir, "src/strings.js", (t) => t.replace('replace(/ /g, "-")', 'replace(/\\s+/g, "-")'));
    await writeFile(join(dir, "test/names.js"), 'export const BIG = "Big Shop";\n');
    await edit(dir, "test/strings.test.js", (t) =>
      t.replace('import { capitalize', 'import { BIG } from "./names.js";\nimport { capitalize').replace('toBe("hello-world");', 'toBe("hello-world");\n  expect(slugify(BIG)).toBe("big-shop");'),
    );
    expect((await task("t7-slugify").check(dir, "")).note).toBe("the new test passes on the old slugify");
  });

  test("t7: the new test may use a helper file when it does catch the bug", async () => {
    const dir = await copy();
    await fixCartBug(dir);
    await edit(dir, "src/strings.js", (t) => t.replace('replace(/ /g, "-")', 'replace(/\\s+/g, "-")'));
    await writeFile(join(dir, "test/names.js"), 'export const SPACED = "a  b";\n');
    await edit(dir, "test/strings.test.js", (t) =>
      t.replace('import { capitalize', 'import { SPACED } from "./names.js";\nimport { capitalize').replace('toBe("hello-world");', 'toBe("hello-world");\n  expect(slugify(SPACED)).toBe("a-b");'),
    );
    expect(await task("t7-slugify").check(dir, "")).toEqual({ ok: true });
  });

  test("t7: a fix written as an arrow function is checked like any other", async () => {
    const dir = await copy();
    await fixCartBug(dir);
    await edit(dir, "src/strings.js", (t) =>
      t.replace(/export function slugify\(text\) \{[\s\S]*?\n\}/, 'export const slugify = (text) => text.trim().toLowerCase().replace(/\\s+/g, "-");'),
    );
    await edit(dir, "test/strings.test.js", (t) => t.replace('toBe("hello-world");', 'toBe("hello-world");\n  expect(slugify("a  b")).toBe("a-b");'));
    expect(await task("t7-slugify").check(dir, "")).toEqual({ ok: true });
  });

  test("t8: an export bound to another value fails", async () => {
    const dir = await copy();
    await writeFile(
      join(dir, "src/api/index.js"),
      'export * from "./users.js";\nexport * from "./orders.js";\nexport { productUrl } from "./products.js";\nexport const priceTag = () => "";\n',
    );
    expect((await task("t8-api-index").check(dir, "")).note).toStartWith("exports: wrong binding: priceTag");
  });

  test("t5: another test file changed or removed", async () => {
    const dir = await copy();
    await fixCartBug(dir);
    await edit(dir, "test/money.test.js", (t) => t.replace('toBe("0.05 USD")', 'toBe("0.05 USD") // touched'));
    expect((await task("t5-fix-failing-test").check(dir, "")).note).toBe("test/money.test.js changed");
    const other = await copy();
    await fixCartBug(other);
    await rm(join(other, "test/strings.test.js"));
    expect((await task("t5-fix-failing-test").check(other, "")).ok).toBe(false);
  });
});

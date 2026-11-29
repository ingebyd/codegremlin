// POLISH-120: the chat rows of the «Чат» mode start their text at the pencil of «Новый чат» or a bit right of it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const px = (css: string, re: RegExp): number => Number(css.match(re)?.[1]);

test("a chat row's left padding is not less than «Новый чат»'s, its right padding stays 8", () => {
  const tree = readFileSync(join(__dirname, "SessionTree.module.css"), "utf8");
  const sidebar = readFileSync(join(__dirname, "Sidebar.module.css"), "utf8");
  const newChat = px(sidebar, /\.newSession \{[^}]*padding: 0 (\d+)px;/);
  const chat = px(tree, /\.list\[data-chat-list\] \.row \{\s*padding-left: (\d+)px;/);
  expect(newChat).toBe(10);
  expect(chat).toBeGreaterThanOrEqual(newChat);
  expect(chat).toBeLessThanOrEqual(newChat + 4);
  expect(tree).toMatch(/\.row \{[^}]*padding: 7px 8px;/);
});

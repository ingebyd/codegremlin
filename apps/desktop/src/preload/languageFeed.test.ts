// @vitest-environment node
// POLISH-076 (codex round 1): a change of the system's languages that arrives before the window subscribes is
// not lost.
import { expect, test } from "vitest";
import { languageFeed } from "./languageFeed";

function main(initial: string[]) {
  let send: ((l: string[]) => void) | null = null;
  const order: string[] = [];
  const feed = languageFeed(
    (onChange) => {
      order.push("listen");
      send = onChange;
    },
    () => {
      order.push("read");
      return initial;
    },
  );
  return { feed, order, change: (l: string[]) => send!(l) };
}

test("listens before it reads the list", () => {
  const m = main(["ru-RU"]);
  expect(m.order).toEqual(["listen", "read"]);
  expect(m.feed.initial).toEqual(["ru-RU"]);
});

test("a change before the window subscribes is handed to it at once", () => {
  const m = main(["en-US"]);
  m.change(["ru-RU"]);
  const got: string[][] = [];
  m.feed.subscribe((l) => got.push(l));
  expect(got).toEqual([["ru-RU"]]);
  m.change(["en-US"]);
  expect(got).toEqual([["ru-RU"], ["en-US"]]);
});

test("no change: nothing at subscribe; unsubscribe stops the calls", () => {
  const m = main(["en-US"]);
  const got: string[][] = [];
  const stop = m.feed.subscribe((l) => got.push(l));
  expect(got).toEqual([]);
  m.change(["ru-RU"]);
  stop();
  m.change(["en-US"]);
  expect(got).toEqual([["ru-RU"]]);
});

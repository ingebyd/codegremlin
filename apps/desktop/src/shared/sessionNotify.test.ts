// @vitest-environment node
import type { SessionMeta } from "@code-gremlin/client";
import { describe, expect, test } from "vitest";
import { firstLine, notificationFor, statusChanges, statusMap } from "./sessionNotify";

const session = (over: Partial<SessionMeta>): SessionMeta =>
  ({ id: "s1", parentId: null, title: "Сессия", status: "running", recap: "", ...over }) as SessionMeta;

describe("statusChanges", () => {
  const prev = statusMap([session({ id: "a", status: "running" }), session({ id: "b", status: "running" }), session({ id: "c", status: "done" })]);
  test("running to done or waiting counts; no change, unknown sessions and other statuses do not", () => {
    const next = [
      session({ id: "a", status: "done" }),
      session({ id: "b", status: "waiting" }),
      session({ id: "c", status: "done" }),
      session({ id: "new", status: "done" }),
    ];
    expect(statusChanges(prev, next).map((c) => [c.session.id, c.kind])).toEqual([
      ["a", "done"],
      ["b", "waiting"],
    ]);
    expect(statusChanges(prev, [session({ id: "a", status: "error" }), session({ id: "b", status: "stopped" }), session({ id: "c", status: "running" })])).toEqual([]);
    // The first state after connecting knows nothing yet.
    expect(statusChanges(new Map(), next)).toEqual([]);
  });
  test("firstLine skips blank lines", () => {
    expect(firstLine("\n  Готово: тесты зелёные  \nдальше")).toBe("Готово: тесты зелёные");
    expect(firstLine("")).toBe("");
  });
});

describe("notificationFor", () => {
  const parent = session({ id: "p", title: "Родитель" });
  test("a chip is titled with its parent; done shows the recap's first line, else «Готово»", () => {
    const chip = session({ id: "c", parentId: "p", title: "Чип", status: "done", recap: "\nДобавил b.txt\nи тесты" });
    expect(notificationFor({ session: chip, kind: "done" }, [parent, chip], "ru")).toEqual({ sessionId: "c", title: "Родитель / Чип", body: "Добавил b.txt" });
    expect(notificationFor({ session: parent, kind: "done" }, [parent], "ru").body).toBe("Готово");
    expect(notificationFor({ session: parent, kind: "waiting" }, [parent], "en")).toEqual({ sessionId: "p", title: "Родитель", body: "Waiting for your answer" });
  });
});

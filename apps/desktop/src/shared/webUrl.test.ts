// Links of web results open in the browser only when they are http(s) (WEB-136).
import { expect, test } from "vitest";
import { webUrl } from "./webUrl";

test("http and https URLs pass; other schemes, logins and junk do not", () => {
  expect(webUrl("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
  expect(webUrl("http://example.com")).toBe("http://example.com/");
  expect(webUrl("file:///etc/passwd")).toBeNull();
  expect(webUrl("javascript:alert(1)")).toBeNull();
  expect(webUrl("vscode://x")).toBeNull();
  expect(webUrl("https://user:pw@example.com/")).toBeNull();
  expect(webUrl("example.com")).toBeNull();
  expect(webUrl(42)).toBeNull();
});

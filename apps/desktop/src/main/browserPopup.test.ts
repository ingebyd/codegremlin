// @vitest-environment node
// BRW-161: the address strip of a sign-in popup shows the address as text (never markup of the page's making), the host
// apart from the rest; the popup's size stays sane whatever the page asks.
import { describe, expect, test } from "vitest";
import { popupPageSize, popupStripHtml } from "./browserPopup";

describe("the popup's address strip", () => {
  test("https: a lock, the host in bold, the path after it", () => {
    const html = popupStripHtml("https://accounts.example.com/o/oauth2/auth?client_id=1&x=<y>");
    expect(html).toContain("<svg");
    expect(html).toContain("<b><bdi>accounts.example.com</bdi></b><span>/o/oauth2/auth?client_id=1&#38;x=%3Cy%3E</span>");
    expect(html).toContain("<title>accounts.example.com</title>");
    expect(html).not.toContain("<script");
  });

  test("http spells out the scheme, no lock; anything else shows as text", () => {
    const http = popupStripHtml("http://login.test:8080/");
    expect(http).not.toContain("<svg");
    expect(http).toContain("<i>http://</i><b><bdi>login.test:8080</bdi></b>");
    expect(http).toContain("<title>http://login.test:8080</title>");
    // An empty document: the origin it runs in, then what it is.
    expect(popupStripHtml("about:blank", "https://opener.test")).toContain("<b><bdi>opener.test</bdi></b><span> about:blank</span>");
    expect(popupStripHtml("about:blank", "null")).toContain("<span>about:blank</span>");
    const odd = popupStripHtml(`about:blank"><script>alert(1)</script>`);
    expect(odd).not.toContain("<script>");
    expect(odd).toContain("&#60;script&#62;");
  });
});

test("the popup's size: as asked within limits, a default when not asked", () => {
  expect(popupPageSize({ width: 480, height: 600 })).toEqual({ width: 480, height: 600 });
  expect(popupPageSize({})).toEqual({ width: 520, height: 640 });
  expect(popupPageSize({ width: 10, height: 99999 })).toEqual({ width: 320, height: 900 });
  expect(popupPageSize({ width: Number.NaN, height: "700" })).toEqual({ width: 520, height: 640 });
});

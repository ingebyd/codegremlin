// design_write (DES-142): a chat's drawings folder, name validation, the size limit, the after-write hook, and the
// tool in chat sessions only.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, taintedCall } from "../permissions/policy.ts";
import { PermissionRules } from "../permissions/store.ts";
import type { PermissionReason } from "../protocol.ts";
import { chatDesignsDir, createDesignWriteTool, designFileName, DESIGN_WRITE_TOOL, MAX_DESIGN_BYTES } from "./write.ts";

const root = mkdtempSync(join(tmpdir(), "designs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

describe("designFileName", () => {
  test("plain names, `.html` added when there is no extension", () => {
    expect(designFileName("landing")).toBe("landing.html");
    expect(designFileName(" deck.HTML ")).toBe("deck.HTML");
    expect(designFileName("Q3 report v2.html")).toBe("Q3 report v2.html");
  });

  test("no folders, `..`, hidden names, other types, control characters or overlong names", () => {
    for (const bad of ["отчёт.текст", "", "  ", "a/b.html", "..\\x.html", "../x", "..", ".hidden.html", "x.htm", "x.js", "a\u0000b", "a:b", `${"a".repeat(100)}.html`])
      expect(() => designFileName(bad)).toThrow(/design_write/);
  });
});

describe("design_write", () => {
  test("folder per session, made on the first write; overwrite allowed; returns the path", async () => {
    const dirA = chatDesignsDir(root, "chat-a");
    const dirB = chatDesignsDir(root, "chat-b");
    expect(dirA).toBe(join(root, "chat-a"));
    expect(existsSync(dirA)).toBe(false);
    const a = createDesignWriteTool({ dir: dirA });
    const b = createDesignWriteTool({ dir: dirB });
    const r1 = await a.execute("c1", { name: "page", html: "<!doctype html><p>one</p>" });
    expect(r1.details).toMatchObject({ path: join(dirA, "page.html"), created: true, bytes: 25 });
    expect(text(r1)).toContain(`design_show("${join(dirA, "page.html")}")`);
    const r2 = await a.execute("c2", { name: "page.html", html: "<p>two</p>" });
    expect(r2.details.created).toBe(false);
    // The transcript card reads the first word (DES-150): «Создан» for `Wrote`, «Перезаписан» for `Overwrote`.
    expect(text(r1).startsWith("Wrote ")).toBe(true);
    expect(text(r2).startsWith("Overwrote ")).toBe(true);
    expect(readFileSync(join(dirA, "page.html"), "utf8")).toBe("<p>two</p>");
    await b.execute("c3", { name: "page", html: "<p>b</p>" });
    expect(readFileSync(join(dirB, "page.html"), "utf8")).toBe("<p>b</p>");
    expect(readFileSync(join(dirA, "page.html"), "utf8")).toBe("<p>two</p>");
  });

  test("a bad name or too much HTML writes nothing", async () => {
    const dir = chatDesignsDir(root, "chat-c");
    const tool = createDesignWriteTool({ dir, maxBytes: 100 });
    await expect(tool.execute("c1", { name: "../escape", html: "<p>x</p>" })).rejects.toThrow(/plain file name/);
    await expect(tool.execute("c2", { name: "big", html: "x".repeat(101) })).rejects.toThrow(/more than 100/);
    expect(existsSync(dir)).toBe(false);
    expect(MAX_DESIGN_BYTES).toBe(512 * 1024);
  });

  test("the after-write hook gets the file and adds its text and details", async () => {
    const seen: string[] = [];
    const tool = createDesignWriteTool({
      dir: chatDesignsDir(root, "chat-d"),
      afterWrite: (path, html) => {
        seen.push(path, html);
        return { text: "Lint: 1 finding.", details: { lint: { count: 1 }, path: "ignored" } };
      },
    });
    const r = await tool.execute("c1", { name: "x", html: "<p>x</p>" });
    expect(seen).toEqual([join(root, "chat-d", "x.html"), "<p>x</p>"]);
    expect(text(r)).toEndWith("\n\nLint: 1 finding.");
    expect(r.details).toMatchObject({ lint: { count: 1 }, path: join(root, "chat-d", "x.html") });
    expect(tool.name).toBe(DESIGN_WRITE_TOOL);
  });

  test("a symbolic link as the drawings folder or the chat's folder: nothing written outside", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const linkedRoot = join(root, "linked-designs");
    symlinkSync(outside, linkedRoot);
    await expect(createDesignWriteTool({ dir: chatDesignsDir(linkedRoot, "c") }).execute("c1", { name: "x", html: "<p>x</p>" })).rejects.toThrow(/not a plain folder/);
    const designs = join(root, "designs-2");
    mkdirSync(designs);
    symlinkSync(outside, join(designs, "chat-e"));
    await expect(createDesignWriteTool({ dir: chatDesignsDir(designs, "chat-e") }).execute("c2", { name: "x", html: "<p>x</p>" })).rejects.toThrow(/not a plain folder/);
    expect(existsSync(join(outside, "x.html"))).toBe(false);
    // Nothing was made in the link's target, not even the chat's folder.
    expect(readdirSync(outside)).toEqual([]);
  });

  test("owner-only folder and file; no temp file left when the write fails; a failing hook still reports the save", async () => {
    const dir = chatDesignsDir(join(root, "designs-3"), "chat-f");
    const tool = createDesignWriteTool({ dir, afterWrite: () => Promise.reject(new Error("lint crashed")) });
    const r = await tool.execute("c1", { name: "a", html: "<p>a</p>" });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "a.html")).mode & 0o777).toBe(0o600);
    expect(r.details).toMatchObject({ path: join(dir, "a.html"), created: true });
    expect(text(r)).toContain("The file is saved, but the check after writing failed: lint crashed");
    mkdirSync(join(dir, "taken.html"));
    await expect(createDesignWriteTool({ dir }).execute("c2", { name: "taken", html: "<p>b</p>" })).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(["a.html", "taken.html"]);
  });

  test("after web content was read, a design_write asks like write does (web taint); a clean chat never asks", async () => {
    expect(taintedCall({ tool: DESIGN_WRITE_TOOL })).toBe(true);
    expect(taintedCall({ tool: "design_read" })).toBe(false);
    const rules = new PermissionRules(join(root, "rules.json"));
    const call = { mode: "auto" as const, tool: DESIGN_WRITE_TOOL, args: { name: "x", html: "" }, cwd: "", scope: "", project: "chat:1" };
    expect(await decide(call, rules)).toEqual({ allow: true });
    const taint = { code: "web_tainted", params: { kind: "fetch", domain: "example.com" } } as unknown as PermissionReason;
    expect(await decide({ ...call, taint }, rules)).toEqual({ allow: false, dangerous: false, reasons: [taint] });
  });
});

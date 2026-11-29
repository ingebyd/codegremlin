// @vitest-environment node
// Guard for SPEC 8.1: no interface strings in components. Every .tsx under src/renderer/src except
// the stand (fixtures copy the design's text) and tests is parsed; JSX text with letters and string
// literals in user-facing attributes fail the test. Text goes through i18next (t("...")).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { describe, expect, test } from "vitest";

const root = join(import.meta.dirname, "../src/renderer/src");
const EXCLUDED_DIRS = new Set(["stand"]);
/** Object keys that carry interface text into primitives (`Menu` items, options). */
const TEXT_KEYS = new Set(["label", "title", "placeholder", "description", "hint", "tooltip"]);
/** Attributes whose value a user reads or hears. */
const TEXT_ATTRIBUTES = new Set(["title", "placeholder", "alt", "label", "aria-label", "aria-description", "aria-placeholder", "description"]);
const LETTER = /\p{L}/u;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return EXCLUDED_DIRS.has(e.name) ? [] : sources(path);
    return e.name.endsWith(".tsx") && !e.name.endsWith(".test.tsx") ? [path] : [];
  });
}

/**
 * Text literals an expression can evaluate to: the literal itself, both branches of `a ? b : c`,
 * the sides of `a && b` / `a ?? b`, a parenthesized or `as`-cast expression.
 */
function textLiterals(n: Node | null | undefined): string[] {
  if (!n) return [];
  switch (n.type) {
    case "StringLiteral":
      return LETTER.test(n.value) ? [n.value] : [];
    case "TemplateLiteral": {
      const raw = n.quasis.map((q) => q.value.cooked ?? "").join("");
      return LETTER.test(raw) ? [raw] : [];
    }
    case "ConditionalExpression":
      return [...textLiterals(n.consequent), ...textLiterals(n.alternate)];
    case "LogicalExpression":
      return [...textLiterals(n.left), ...textLiterals(n.right)];
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return textLiterals(n.expression);
    default:
      return [];
  }
}

/** Findings as `file:line text`. */
export function findUiStrings(file: string, text: string): string[] {
  const ast = parse(text, { sourceType: "module", plugins: ["typescript", "jsx"] });
  const found: string[] = [];
  const report = (node: Node, value: string) => found.push(`${relative(root, file)}:${node.loc?.start.line} ${JSON.stringify(value.trim())}`);
  const visit = (node: Node, parent: Node | null) => {
    if (node.type === "JSXText" && LETTER.test(node.value)) report(node, node.value);
    if (node.type === "JSXExpressionContainer" && (parent?.type === "JSXElement" || parent?.type === "JSXFragment")) {
      for (const v of textLiterals(node.expression as Node)) report(node, v);
    }
    if (node.type === "JSXAttribute" && node.name.type === "JSXIdentifier" && TEXT_ATTRIBUTES.has(node.name.name)) {
      const init = node.value;
      for (const v of textLiterals(init?.type === "JSXExpressionContainer" ? (init.expression as Node) : (init as Node))) report(node, v);
    }
    if (node.type === "ObjectProperty" && !node.computed) {
      const key = node.key.type === "Identifier" ? node.key.name : node.key.type === "StringLiteral" ? node.key.value : null;
      if (key && TEXT_KEYS.has(key)) for (const v of textLiterals(node.value as Node)) report(node, v);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "leadingComments" || key === "trailingComments") continue;
      const children = Array.isArray(value) ? value : [value];
      for (const c of children) if (c && typeof c === "object" && typeof (c as Node).type === "string") visit(c as Node, node);
    }
  };
  visit(ast.program, null);
  return found;
}

describe("no interface strings in components", () => {
  test("components use i18n for every visible string", () => {
    const files = sources(root);
    expect(files.length).toBeGreaterThan(5);
    expect(files.flatMap((f) => findUiStrings(f, readFileSync(f, "utf8")))).toEqual([]);
  });

  test("the check catches JSX text, text attributes and literal children", () => {
    const src = `export const A = () => <div title="Подсказка"><span>Новая сессия</span>{"Ещё"}<i aria-label='Close' /><b className="x">{t("ok")}</b></div>;`;
    expect(findUiStrings(join(root, "x.tsx"), src)).toEqual([
      'x.tsx:1 "Подсказка"',
      'x.tsx:1 "Новая сессия"',
      'x.tsx:1 "Ещё"',
      'x.tsx:1 "Close"',
    ]);
  });

  test("the check catches text in item objects passed to primitives", () => {
    const src = `const items = [{ id: "r", label: "Переименовать", shortcut: "↵" }, { id: "x", label: t("a") }];`;
    expect(findUiStrings(join(root, "x.tsx"), src)).toEqual(['x.tsx:1 "Переименовать"']);
  });

  test("the check looks into conditional text", () => {
    const src = `export const A = ({ busy, t }) => <p aria-label={busy ? "Занят" : t("ok")}>{busy ? "Loading" : "Ready"}{busy && \`Wait\`}{t("x") ?? "Fallback"}</p>;`;
    expect(findUiStrings(join(root, "x.tsx"), src)).toEqual([
      'x.tsx:1 "Занят"',
      'x.tsx:1 "Loading"',
      'x.tsx:1 "Ready"',
      'x.tsx:1 "Wait"',
      'x.tsx:1 "Fallback"',
    ]);
  });
});

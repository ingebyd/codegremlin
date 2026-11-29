// Syntax highlighting of code blocks (Decisions: Shiki with schemes matched to the design tokens).
// One theme whose colors are CSS variables (code-tokens.css), so the system theme switches the
// scheme without highlighting again. The JavaScript regex engine keeps the renderer free of WASM
// (the CSP has no 'wasm-unsafe-eval'), and the synchronous highlighter colors a block in the same
// render as its text: no flash of plain code, nothing to wait for in the visual check.
import { createHighlighterCoreSync, type HighlighterCore, type ThemeRegistration } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import c from "shiki/langs/c.mjs";
import cpp from "shiki/langs/cpp.mjs";
import css from "shiki/langs/css.mjs";
import diff from "shiki/langs/diff.mjs";
import dockerfile from "shiki/langs/dockerfile.mjs";
import go from "shiki/langs/go.mjs";
import html from "shiki/langs/html.mjs";
import ini from "shiki/langs/ini.mjs";
import java from "shiki/langs/java.mjs";
import javascript from "shiki/langs/javascript.mjs";
import json from "shiki/langs/json.mjs";
import jsonc from "shiki/langs/jsonc.mjs";
import jsx from "shiki/langs/jsx.mjs";
import kotlin from "shiki/langs/kotlin.mjs";
import lua from "shiki/langs/lua.mjs";
import make from "shiki/langs/make.mjs";
import markdown from "shiki/langs/markdown.mjs";
import php from "shiki/langs/php.mjs";
import python from "shiki/langs/python.mjs";
import ruby from "shiki/langs/ruby.mjs";
import rust from "shiki/langs/rust.mjs";
import scss from "shiki/langs/scss.mjs";
import shellscript from "shiki/langs/shellscript.mjs";
import sql from "shiki/langs/sql.mjs";
import swift from "shiki/langs/swift.mjs";
import toml from "shiki/langs/toml.mjs";
import tsx from "shiki/langs/tsx.mjs";
import typescript from "shiki/langs/typescript.mjs";
import xml from "shiki/langs/xml.mjs";
import yaml from "shiki/langs/yaml.mjs";
import zig from "shiki/langs/zig.mjs";
import "./code-tokens.css";

const v = (name: string) => `var(--code-${name})`;

/**
 * Scopes to design colors. design.pen colors four kinds of tokens (screen 1, «session/resume.ts»):
 * keywords and primitive types, the name of a declared function, strings, everything else plain
 * (calls, variables, operators, punctuation). Only the name in a definition is a "function": a
 * `meta.function` selector would also catch every call inside a function body. Comments, numbers, types and diff lines use the
 * nearest design colors (code-tokens.css).
 */
const THEME: ThemeRegistration = {
  name: "agent",
  type: "dark",
  fg: v("plain"),
  bg: "transparent",
  colors: { "editor.foreground": v("plain"), "editor.background": "transparent" },
  settings: [
    { settings: { foreground: v("plain") } },
    {
      scope: ["keyword", "storage", "storage.type", "storage.modifier", "support.type.primitive", "support.type.builtin", "constant.language", "variable.language"],
      settings: { foreground: v("keyword") },
    },
    { scope: ["keyword.operator", "punctuation"], settings: { foreground: v("plain") } },
    {
      scope: ["keyword.operator.new", "keyword.operator.expression", "keyword.operator.logical.python", "keyword.operator.word"],
      settings: { foreground: v("keyword") },
    },
    {
      scope: [
        "meta.definition.function entity.name.function",
        "meta.definition.method entity.name.function",
        "meta.function.definition entity.name.function",
        "meta.function.python entity.name.function",
        "entity.name.function.definition",
        "entity.name.type",
        "entity.name.class",
        "support.class",
        "constant.numeric",
      ],
      settings: { foreground: v("function") },
    },
    { scope: ["string", "string punctuation.definition.string", "markup.inline.raw"], settings: { foreground: v("string") } },
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: v("comment") } },
    { scope: ["markup.inserted", "punctuation.definition.inserted"], settings: { foreground: v("inserted") } },
    { scope: ["markup.deleted", "punctuation.definition.deleted"], settings: { foreground: v("deleted") } },
  ],
};

const LANGS = [
  c, cpp, css, diff, dockerfile, go, html, ini, java, javascript, json, jsonc, jsx, kotlin, lua, make, markdown, php,
  python, ruby, rust, scss, shellscript, sql, swift, toml, tsx, typescript, xml, yaml, zig,
];

let highlighter: HighlighterCore | null = null;

function get(): HighlighterCore {
  highlighter ??= createHighlighterCoreSync({
    themes: [THEME],
    langs: LANGS,
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  return highlighter;
}

export interface CodeToken {
  content: string;
  /** CSS color (a var() of code-tokens.css). */
  color?: string;
}

/** Language id Shiki knows for a fence language (`ts`, `sh`, `py` are aliases), or null. */
export function resolveLanguage(lang: string | undefined): string | null {
  if (!lang) return null;
  const id = lang.toLowerCase();
  const h = get();
  return h.getLoadedLanguages().includes(id) ? id : null;
}

/**
 * Lines of colored tokens. Unknown languages and plain text give one plain token per line. The text
 * of every line, joined with "\n", is the input: nothing is dropped or reordered.
 */
export function highlight(code: string, lang: string | undefined): CodeToken[][] {
  const id = resolveLanguage(lang);
  if (!id) return code.split("\n").map((line) => [{ content: line }]);
  return get()
    .codeToTokensBase(code, { lang: id, theme: "agent" })
    .map((line) => line.map((t) => ({ content: t.content, color: t.color })));
}

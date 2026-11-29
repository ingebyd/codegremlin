// Agent text: markdown (DESIGN-SPEC 5.1) with react-markdown and remark-gfm (Decisions). Every tag
// maps to the design's look; raw HTML in the text is not rendered (react-markdown default).
import { memo, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Element, ElementContent, Root } from "hast";
import { CodeBlock } from "./CodeBlock";
import s from "./Transcript.module.css";

const CARET = "data-caret";

/**
 * Puts the streaming caret at the end of the last block that holds text (a paragraph, a list item).
 * The footnotes section the parser adds at the end is not part of the reply's flow and is skipped; a
 * reply that ends with a code block or a table gets the caret on its own line under it, where the
 * text arrives.
 */
function rehypeCaret() {
  return (tree: Root) => {
    const caret: Element = { type: "element", tagName: "span", properties: { [CARET]: "" }, children: [] };
    let parent: Root | Element = tree;
    for (;;) {
      const children: readonly (Root | Element)["children"][number][] = parent.children;
      const last = [...children]
        .reverse()
        .find((c) => (c.type === "element" && !isFootnotes(c)) || (c.type === "text" && c.value.trim()));
      if (!last || last.type !== "element" || !TEXT_CONTAINERS.has(last.tagName)) break;
      parent = last;
      if (!last.children.some((c: ElementContent) => c.type === "element" && TEXT_CONTAINERS.has(c.tagName))) break;
    }
    // Under the root, before the footnotes section, so the caret follows the reply's text.
    const notes = parent === tree ? tree.children.findIndex((c) => c.type === "element" && isFootnotes(c)) : -1;
    if (notes >= 0) tree.children.splice(notes, 0, caret);
    else parent.children.push(caret);
  };
}
function isFootnotes(e: Element): boolean {
  return e.tagName === "section" && "dataFootnotes" in e.properties;
}
const TEXT_CONTAINERS = new Set(["p", "ol", "ul", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"]);

export function Caret() {
  return <span className={s.caret} aria-hidden />;
}

const components: Components = {
  ol: ({ node: _node, start, children }) => (
    <ol className={s.list} style={start != null && start !== 1 ? ({ "--start": start - 1 } as CSSProperties) : undefined}>
      {children}
    </ol>
  ),
  ul: ({ node: _node, children }) => <ul className={s.list}>{children}</ul>,
  li: ({ node: _node, id, children }) => (
    <li id={id} className={s.li}>
      <div className={s.liBody}>{children}</div>
    </li>
  ),
  table: ({ node: _node, children }) => <table className={s.table}>{children}</table>,
  a: ({ node: _node, href, children, ...rest }) =>
    href?.startsWith("#") ? (
      // Footnote links stay in their reply: ids repeat across replies, so look in this one.
      <a {...rest} href={href} onClick={(e) => scrollToNote(e, href.slice(1))}>
        {children}
      </a>
    ) : (
      <a {...rest} href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ),
  // No automatic requests to hosts a model picked: an image shows its alt text.
  img: ({ node: _node, alt }) => <>{alt}</>,
  blockquote: ({ node: _node, children }) => (
    <blockquote data-stroke="line-strong" data-edge="left">
      {children}
    </blockquote>
  ),
  span: ({ node: _node, ...props }) => (CARET in props ? <Caret /> : <span {...props} />),
  pre: ({ node }) => {
    const code = node?.children.find((c): c is Element => c.type === "element" && c.tagName === "code");
    const lang = classLanguage(code?.properties.className);
    const meta = (code?.data as { meta?: string } | undefined)?.meta ?? "";
    const text = code ? textOf(code).replace(/\n$/, "") : "";
    // Everything after the language is the path (it may contain spaces).
    return <CodeBlock code={text} lang={lang} path={meta.trim() || undefined} />;
  },
  code: ({ node: _node, children }) => <code className={s.inlineCode}>{children}</code>,
};

function scrollToNote(e: MouseEvent<HTMLAnchorElement>, id: string) {
  e.preventDefault();
  const reply = e.currentTarget.closest(`.${s.md}`);
  // The parser percent-encodes non-ASCII labels in both the link and the id; try both spellings.
  const find = (v: string) => reply?.querySelector(`[id="${CSS.escape(v)}"]`);
  let target = find(id);
  if (!target) {
    try {
      target = find(decodeURIComponent(id));
    } catch {
      // Not valid percent-encoding: nothing else to try.
    }
  }
  target?.scrollIntoView({ block: "nearest" });
}

function classLanguage(className: unknown): string | undefined {
  const list = Array.isArray(className) ? className : typeof className === "string" ? className.split(" ") : [];
  const cls = list.find((c): c is string => typeof c === "string" && c.startsWith("language-"));
  return cls?.slice("language-".length);
}

function textOf(n: ElementContent | Element): string {
  if (n.type === "text") return n.value;
  if (n.type === "element") return n.children.map(textOf).join("");
  return "";
}

export interface MarkdownProps {
  text: string;
  /** The reply is being streamed: the caret ends the text. */
  live?: boolean;
}

/** Markdown of an agent reply. Finished replies do not re-render while the next one streams. */
export const Markdown = memo(function Markdown({ text, live }: MarkdownProps): ReactNode {
  const { t } = useTranslation();
  if (live && !text.trim()) {
    // Nothing streamed yet: the caret alone.
    return (
      <div className={s.md}>
        <Caret />
      </div>
    );
  }
  return (
    <div className={s.md}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        remarkRehypeOptions={{ footnoteLabel: t("transcript.footnotes.label"), footnoteBackLabel: t("transcript.footnotes.back") }}
        rehypePlugins={live ? [rehypeCaret] : []}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

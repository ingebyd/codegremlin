// Code block of an agent reply (DESIGN-SPEC 5.1, screen 1): path on top in mono, copy button,
// highlighted lines.
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy } from "lucide-react";
import { Icon } from "@/ui";
import { highlight } from "./highlight";
import s from "./Transcript.module.css";

/** How long the copy button shows a check after copying. */
const COPIED_MS = 1500;

export interface CodeBlockProps {
  code: string;
  /** Fence language (`ts`). */
  lang?: string;
  /** File path from the fence (```ts session/resume.ts); the head shows it, else the language. */
  path?: string;
}

export function CodeBlock({ code, lang, path }: CodeBlockProps) {
  const { t } = useTranslation();
  // While a reply streams the block grows with every delta: highlighting at low priority lets React
  // skip the versions it has no time for instead of holding up the text and the scroll.
  const deferred = useDeferredValue(code);
  const lines = useMemo(() => highlight(deferred, lang), [deferred, lang]);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), COPIED_MS);
    });
  };

  return (
    <div className={s.code} data-stroke="line">
      <div className={s.codeHead}>
        <span className={s.codePath}>{path ?? lang ?? ""}</span>
        <button type="button" className={s.copy} onClick={copy} aria-label={t(copied ? "transcript.code.copied" : "transcript.code.copy")}>
          <Icon icon={copied ? Check : Copy} size={13} />
        </button>
      </div>
      <div className={s.codeLines}>
        {lines.map((line, i) => (
          <div key={i} className={s.codeLine}>
            {line.map((tok, j) => (
              <span key={j} style={tok.color ? { color: tok.color } : undefined}>
                {tok.content}
              </span>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

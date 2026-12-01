// The preview comments waiting over a session's composer (DES-149): each comment the user adds in the preview stands
// here at once as a compact chip («#1 кнопка: сделать крупнее»), next to the pending messages bar (POLISH-121, 7.3),
// and leaves with the composer's next message (`composeMessage`). A click on a chip opens its file's preview and shows
// the pin; «×» takes the comment out of the queue and its pin off the page (the comment is gone, not kept unsent).
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { des149Ru } from "@/i18n/locales/des149";
import { panelActions } from "@/features/right-panel/panelStore";
import { Icon } from "@/ui";
import { fileName } from "../path";
import { useCommentsStore, useSessionComments, type PreviewComment } from "./model";
import q from "./CommentQueue.module.css";

/** Tags with a word of their own in the chip, by that word; any other shows as its tag name. */
type TagWord = keyof (typeof des149Ru)["commentQueue"]["tags"];
const TAG_WORDS = new Map<string, TagWord>(
  (
    [
      ["link", "a"],
      ["button", "button"],
      ["image", "img picture"],
      ["drawing", "svg canvas"],
      ["video", "video"],
      ["heading", "h1 h2 h3 h4 h5 h6"],
      ["paragraph", "p"],
      ["field", "input textarea"],
      ["list", "select ul ol"],
      ["item", "li"],
      ["menu", "nav"],
      ["header", "header"],
      ["footer", "footer"],
      ["section", "section"],
      ["table", "table"],
      ["form", "form"],
      ["caption", "label"],
      ["text", "span"],
      ["block", "div"],
    ] as const
  ).flatMap(([word, tags]) => tags.split(" ").map((tag) => [tag, word] as const)),
);

/** The chip's short name of what a comment points at: «участок» for a stroke, the element's kind for a click. */
export function targetLabel(t: TFunction, c: PreviewComment): string {
  if (c.target.kind === "area") return t("commentQueue.area");
  const tag = c.target.members[0]!.tag.toLowerCase();
  const word = TAG_WORDS.get(tag);
  return word ? t(`commentQueue.tags.${word}`) : tag;
}

export function CommentQueue({ sessionId, className }: { sessionId: string; className?: string }) {
  const { t } = useTranslation();
  const files = useSessionComments(sessionId);
  const count = files.reduce((n, f) => n + f.comments.length, 0);
  if (count === 0) return null;
  const title = t("commentQueue.title", { count });
  return (
    <div className={[q.queue, className].filter(Boolean).join(" ")} data-stroke="line" role="group" aria-label={title} data-comment-queue="">
      <span className={q.count}>{title}</span>
      <div className={q.chips}>
        {files.flatMap((f) =>
          f.comments.map((c, i) => {
            const n = i + 1;
            const label = `#${n} ${targetLabel(t, c)}: ${c.text.replace(/\s+/g, " ")}`;
            return (
              <span key={`${f.key}\n${c.id}`} className={q.chip} data-queue-comment={n} data-queue-file={f.path}>
                <button
                  type="button"
                  className={q.chipOpen}
                  title={t("commentQueue.open", { file: fileName(c.path), text: `#${n} ${c.text}` })}
                  onClick={() => {
                    // The path this comment's tab was opened with (another spelling of the file may have gone since).
                    panelActions.showPreview({ sessionId, path: c.path });
                    useCommentsStore.getState().requestFocus(f.key, c.id);
                  }}
                >
                  {label}
                </button>
                <button
                  type="button"
                  className={q.chipRemove}
                  aria-label={t("commentQueue.remove", { n, file: fileName(c.path) })}
                  title={t("commentQueue.removeHint")}
                  onClick={() => useCommentsStore.getState().remove(f.key, c.id)}
                  data-queue-remove=""
                >
                  <Icon icon={X} size={12} />
                </button>
              </span>
            );
          }),
        )}
      </div>
    </div>
  );
}
